// Crash recovery and refusal behavior of the HNS custody challenge journal lock.
// Uses real files, real OS child processes, SIGKILL and the real flock(2) mutex.
//
// Ways this lock could fail, written before the implementation:
//  1. A holder killed by SIGKILL, OOM or reboot leaves a record that blocks every later run.
//  2. A crash while creating the record leaves it empty or truncated, and it is never reclaimed.
//  3. PID reuse blocks the next run without a real lock holder.
//  4. A live holder is displaced because its record was damaged or removed.
//  5. Two reclaimers both see the same dead record and both enter the critical section.
//  6. A non-positive pid reaches kill(2), where 0 and -1 address process groups.
//  7. Reclaim follows or replaces a symlink, hard link, FIFO, directory, oversized
//     or group-readable entry that this tool did not create.
//  8. A record is visible before it is complete.
//  9. Normal return or a thrown callback leaves the record or the mutex held.
// 10. Reclaim damages the write-ahead journal that the dead process left behind.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { createFileCustodyChallengeJournal } from "../deploy/linux/hns-entrance-join.ts";

const ZONE = "exampletld.";
const JOIN_MODULE_URL = new URL("../deploy/linux/hns-entrance-join.ts", import.meta.url).href;
const LOCKED = { message: "hns_custody_challenge_journal_locked" };
const UNSAFE = { message: "hns_custody_challenge_journal_lock_unsafe" };
const PENDING = { issuedAtSeconds: 1_790_200_100, nonceHex: "11".repeat(24) };

const CHILD_SOURCE = `
const [moduleUrl, journalFile, zone, mode, sectionFile] = process.argv.slice(1);
const { open, unlink } = await import("node:fs/promises");
const { createFileCustodyChallengeJournal } = await import(moduleUrl);
const journal = createFileCustodyChallengeJournal(journalFile, zone);
if (mode === "hold") {
  await journal.withLock(async () => {
    await journal.beforePatch(${JSON.stringify(PENDING)}, null);
    process.stdout.write("held\\n");
    // The parent keeps this pipe open until SIGKILL. Its end listener must
    // retain the suspended callback and the FileHandle holding the flock.
    await new Promise((resolve) => {
      process.stdin.once("end", resolve);
      process.stdin.resume();
    });
  });
  process.exit(0);
}
process.stdout.write("ready\\n");
await new Promise((resolve) => process.stdin.once("data", resolve));
let outcome;
try {
  outcome = await journal.withLock(async () => {
    let section;
    try {
      section = await open(sectionFile, "wx");
    } catch {
      return "overlap";
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    await section.close();
    await unlink(sectionFile);
    return "acquired";
  });
} catch (error) {
  outcome = error.message;
}
process.stdout.write("outcome=" + outcome + "\\n");
process.stdin.destroy();
`;

const EXPECTED_OUTCOMES: Record<string, string> = {
  killedHolder: "recovered_with_journal_intact",
  deadOrMalformed: "reclaimed",
  livePid: "reclaimed_while_unrelated_process_alive",
  unsafeEntries: "refused",
  competingReclaimers: "mutually_exclusive",
  callbackFailure: "released",
};
const outcomes: Record<string, string> = {};
after(() => {
  // A failed or filtered-out test leaves its outcome unset, and no receipt may be printed.
  if (Object.keys(outcomes).length !== Object.keys(EXPECTED_OUTCOMES).length) return;
  assert.deepEqual(outcomes, EXPECTED_OUTCOMES, "hns_custody_journal_lock_evidence_incomplete");
  const body = JSON.stringify(
    Object.fromEntries(Object.entries(outcomes).sort(([a], [b]) => (a < b ? -1 : 1))),
  );
  const sha256 = createHash("sha256").update(body, "utf8").digest("hex");
  console.log(`hns-custody-journal-lock-evidence ${body} sha256=${sha256}`);
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hns-journal-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journalFile = join(dir, "plan.json.custody-challenge.json");
  return {
    dir,
    journalFile,
    lockFile: `${journalFile}.lock`,
    mutexFile: `${journalFile}.lock.mutex`,
    journal: createFileCustodyChallengeJournal(journalFile, ZONE),
  };
}

function startChild(t: TestContext, journalFile: string, mode: "hold" | "race", sectionFile = "") {
  const child = spawn(
    process.execPath,
    [
      ...process.execArgv,
      "--input-type=module",
      "-e",
      CHILD_SOURCE,
      JOIN_MODULE_URL,
      journalFile,
      ZONE,
      mode,
      sectionFile,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await closed;
  });
  return {
    child,
    closed,
    output: () => output,
    waitFor: (token: string) =>
      new Promise<void>((resolve, reject) => {
        const check = () => {
          if (output.includes(token)) resolve();
        };
        child.stdout.on("data", check);
        child.once("close", () => reject(new Error(`child_closed_before_${token}`)));
        check();
      }),
  };
}

/** A pid whose process has exited and been reaped. */
function deadPid(): number {
  const result = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.equal(result.status, 0);
  return result.pid;
}

function record(pid: unknown): string {
  return `${JSON.stringify({ pid, zone: ZONE, startedAtMs: 1 })}\n`;
}

async function assertAcquires(f: ReturnType<typeof fixture>): Promise<void> {
  const result = await f.journal.withLock(async () => {
    const stat = lstatSync(f.lockFile);
    assert.equal(stat.isFile() && stat.nlink === 1, true);
    assert.equal(stat.mode & 0o777, 0o600);
    const held = JSON.parse(readFileSync(f.lockFile, "utf8")) as { pid: number; zone: string };
    assert.equal(held.pid, process.pid);
    assert.equal(held.zone, ZONE);
    return "ran";
  });
  assert.equal(result, "ran");
  assert.equal(existsSync(f.lockFile), false);
}

async function assertRefuses(
  f: ReturnType<typeof fixture>,
  expected: { message: string },
): Promise<void> {
  let entered = false;
  await assert.rejects(
    () =>
      f.journal.withLock(async () => {
        entered = true;
      }),
    expected,
  );
  assert.equal(entered, false);
}

test("a SIGKILLed holder blocks others while alive and is recovered by the next acquisition", { timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const holder = startChild(t, f.journalFile, "hold");
  await holder.waitFor("held\n");
  const held = JSON.parse(readFileSync(f.lockFile, "utf8")) as { pid: number };
  assert.equal(held.pid, holder.child.pid);
  await assertRefuses(f, LOCKED);

  // Losing the record must not displace a holder that is still running.
  truncateSync(f.lockFile, 5);
  await assertRefuses(f, LOCKED);
  unlinkSync(f.lockFile);
  await assertRefuses(f, LOCKED);
  writeFileSync(f.lockFile, record(held.pid), { mode: 0o600 });

  holder.child.kill("SIGKILL");
  await holder.closed;
  assert.equal(existsSync(f.lockFile), true);
  const mutexInode = lstatSync(f.mutexFile).ino;

  assert.deepEqual(await f.journal.withLock(() => f.journal.loadPriorChallenges()), [PENDING]);
  await assertAcquires(f);
  const mutex = lstatSync(f.mutexFile);
  assert.equal(mutex.ino, mutexInode);
  assert.equal(mutex.mode & 0o777, 0o600);
  outcomes.killedHolder = "recovered_with_journal_intact";
});

test("dead and malformed records are reclaimed, including pids that must never be signalled", async (t) => {
  const f = fixture(t);
  const complete = record(deadPid());
  const records: Record<string, string> = {
    dead: complete,
    empty: "",
    truncated: complete.slice(0, 9),
    notJson: "not json\n",
    jsonNull: "null\n",
    jsonArray: "[]\n",
    missingPid: "{}\n",
    // kill(0, 0) and kill(-1, 0) succeed, so probing either would look live and refuse.
    zeroPid: record(0),
    negativePid: record(-1),
    stringPid: record(String(process.pid)),
    fractionalPid: record(1.5),
    outOfRangePid: record(2 ** 40),
  };
  // Awaiting t.test does not throw when the subtest fails, so each one reports its own success.
  const reclaimed: string[] = [];
  for (const [name, content] of Object.entries(records)) {
    writeFileSync(f.lockFile, content, { mode: 0o600 });
    await t.test(name, async () => {
      await assertAcquires(f);
      reclaimed.push(name);
    });
  }
  assert.deepEqual(reclaimed, Object.keys(records));
  // A leftover sibling must neither block the next acquisition nor be deleted.
  writeFileSync(`${f.lockFile}.tmp`, "{", { mode: 0o600 });
  await assertAcquires(f);
  assert.equal(readFileSync(`${f.lockFile}.tmp`, "utf8"), "{");
  outcomes.deadOrMalformed = "reclaimed";
});

test("an unrelated live pid cannot block a free kernel mutex", { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => live.once("exit", () => resolve()));
  t.after(() => { if (live.exitCode === null && !live.signalCode) live.kill("SIGKILL"); });
  assert.ok(live.pid);
  // Exercise a system PID, this very process and an independent running child.
  for (const pid of [1, process.pid, live.pid]) {
    writeFileSync(f.lockFile, record(pid), { mode: 0o600 });
    await assertAcquires(f);
    assert.equal(live.exitCode, null);
    assert.equal(live.signalCode, null);
  }
  live.kill("SIGKILL");
  await exited;
  await assertAcquires(f);
  outcomes.livePid = "reclaimed_while_unrelated_process_alive";
});

test("unsafe lock and mutex entries are refused and left in place", { timeout: 30_000 }, async (t) => {
  const reclaimable = record(deadPid());
  const unsafe: Record<string, (path: string, dir: string) => void> = {
    symlink: (path, dir) => {
      writeFileSync(join(dir, "target"), reclaimable, { mode: 0o600 });
      symlinkSync(join(dir, "target"), path);
    },
    danglingSymlink: (path, dir) => symlinkSync(join(dir, "absent"), path),
    hardlink: (path, dir) => {
      writeFileSync(join(dir, "other"), reclaimable, { mode: 0o600 });
      linkSync(join(dir, "other"), path);
    },
    groupReadable: (path) => {
      writeFileSync(path, reclaimable);
      chmodSync(path, 0o640);
    },
    directory: (path) => mkdirSync(path, { mode: 0o700 }),
    fifo: (path) => {
      execFileSync("mkfifo", ["-m", "600", path]);
    },
  };
  const oversized = (path: string) =>
    writeFileSync(path, reclaimable.padEnd(4097, " "), { mode: 0o600 });

  const refused: string[] = [];
  for (const entry of ["lockFile", "mutexFile"] as const) {
    const cases = entry === "lockFile" ? { ...unsafe, oversized } : unsafe;
    for (const [name, plant] of Object.entries(cases)) {
      await t.test(`${entry} ${name}`, async (st) => {
        const f = fixture(st);
        plant(f[entry], f.dir);
        const before = lstatSync(f[entry]);
        await assertRefuses(f, UNSAFE);
        const current = lstatSync(f[entry]);
        assert.equal(current.ino, before.ino);
        assert.equal(current.mode, before.mode);
        assert.equal(current.size, before.size);
        assert.equal(existsSync(join(f.dir, "absent")), false);
        refused.push(`${entry} ${name}`);
      });
    }
  }
  assert.deepEqual(refused, [
    ...[...Object.keys(unsafe), "oversized"].map((name) => `lockFile ${name}`),
    ...Object.keys(unsafe).map((name) => `mutexFile ${name}`),
  ]);
  outcomes.unsafeEntries = "refused";
});

test("competing processes reclaiming one dead record never overlap", { timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  writeFileSync(f.lockFile, record(deadPid()), { mode: 0o600 });
  const sectionFile = join(f.dir, "critical-section");
  const racers = Array.from({ length: 6 }, () => startChild(t, f.journalFile, "race", sectionFile));
  await Promise.all(racers.map((racer) => racer.waitFor("ready\n")));
  for (const racer of racers) racer.child.stdin.write("go\n");
  await Promise.all(racers.map((racer) => racer.closed));

  const results = racers.map((racer) => /outcome=(.*)\n/.exec(racer.output())?.[1]);
  assert.equal(
    results.every((result) => result === "acquired" || result === LOCKED.message),
    true,
    `unexpected_outcomes:${results.join(",")}`,
  );
  assert.equal(results.includes("acquired"), true);
  assert.equal(existsSync(f.lockFile), false);
  await assertAcquires(f);
  outcomes.competingReclaimers = "mutually_exclusive";
});

test("a throwing callback keeps its error and releases the lock", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    () =>
      f.journal.withLock(async () => {
        await assertRefuses(f, LOCKED);
        throw new Error("callback_failed");
      }),
    { message: "callback_failed" },
  );
  assert.equal(existsSync(f.lockFile), false);
  await assertAcquires(f);
  outcomes.callbackFailure = "released";
});
