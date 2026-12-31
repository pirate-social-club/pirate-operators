/** The pauses of an application that keeps stopping. The restart itself runs in
 * web2-service-kill-restart.test.ts. This would take hours, so the clock is moved.
 * Ways it can go wrong, written before the code:
 * - a loop tries every few seconds for ever, and its files add up;
 * - a refused start does not count, or counts differently from a crash;
 * - some good minutes inside a loop make it fast again;
 * - one crash after a healthy hour has to wait for ten minutes;
 * - an ended application is only noticed after the repair, or never while another
 *   operation runs. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { createWeb2AppWatch } from "../deploy/linux/web2-app-watch.ts";

const SECOND = 1_000, MINUTE = 60 * SECOND, LOOK = 2 * SECOND;
const NO_PROCESS = 2 ** 30;

for (const kind of ["crashes", "refused starts"] as const)
  test(`a loop of ${kind} slows to ten minutes, and only a healthy hour ends it`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const started: ChildProcess[] = [], at: number[] = [];
    let time = 0, healthy = false;
    const watch = createWeb2AppWatch({
      now: () => time,
      busy: () => false,
      answers: async () => false,
      async repair() {
        at.push(time);
        if (!healthy && kind === "refused starts") throw new Error("fixture_refused");
        let pid = NO_PROCESS;
        if (healthy) {
          const child = spawn("sleep", ["300"], { stdio: "ignore" });
          started.push(child);
          await once(child, "spawn");
          pid = child.pid!;
        }
        watch.watch([{ actual: { State: { Pid: pid } } }]);
        return "started";
      },
    });
    t.after(() => { watch.stop(); for (const child of started) child.kill("SIGKILL"); });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const pass = async (ms: number, until = () => false) => {
      for (const end = time + ms; time < end && !until();) {
        time += LOOK;
        t.mock.timers.tick(LOOK);
        await settle();
      }
    };
    /** The application runs for this long and then stops. How long until the next start? */
    const pauseAfterRunning = async (ms: number) => {
      healthy = true;
      const count = started.length;
      await pass(11 * MINUTE, () => started.length > count);
      while (started.at(-1)?.pid === undefined) await settle();
      await settle();
      assert.equal(started.length, count + 1, "it is started");
      const starts = at.length;
      await pass(ms);
      assert.equal(at.length, starts, "a running application is left alone");
      healthy = false;
      const child = started.at(-1)!, ended = once(child, "exit");
      child.kill("SIGKILL");
      await ended;
      const stopped = time;
      await pass(11 * MINUTE, () => at.length > starts);
      assert.equal(at.length, starts + 1);
      return at.at(-1)! - stopped;
    };

    watch.watch([{ actual: { State: { Pid: NO_PROCESS } } }]);
    await pass(45 * MINUTE);
    const gaps = at.slice(1).map((value, index) => value - at[index]!);
    assert(at[0]! <= 6 * SECOND, "the first start comes within seconds");
    assert(gaps.slice(0, 4).every((gap) => gap <= 40 * SECOND), String(gaps));
    assert(gaps.length >= 7 && gaps.slice(4).every((gap) => gap >= 10 * MINUTE && gap <= 10 * MINUTE + 3 * LOOK), String(gaps));

    assert(await pauseAfterRunning(50 * MINUTE) >= 10 * MINUTE, "fifty good minutes do not end the loop");
    assert(await pauseAfterRunning(61 * MINUTE) <= 6 * SECOND, "a healthy hour does");
  });

test("an ended application is reported once, before its repair and during another operation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const child = spawn("sleep", ["300"], { stdio: "ignore" });
  await once(child, "spawn");
  const events: string[] = [];
  let time = 0, busy = false;
  const watch = createWeb2AppWatch({
    now: () => time,
    busy: () => busy,
    answers: async () => false,
    ended: () => { events.push("ended"); },
    async repair() { events.push("repair"); throw new Error("fixture_refused"); },
  });
  t.after(() => { watch.stop(); child.kill("SIGKILL"); });
  const look = async (times = 1) => {
    for (; times > 0; times--) {
      time += LOOK;
      t.mock.timers.tick(LOOK);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  watch.watch([{ actual: { State: { Pid: child.pid! } } }]);
  await look(3);
  assert.deepEqual(events, []);
  busy = true;
  const ended = once(child, "exit");
  child.kill("SIGKILL");
  await ended;
  await look(3);
  assert.deepEqual(events, ["ended"]);
  busy = false;
  await look(3);
  assert.deepEqual(events, ["ended", "repair"]);
  watch.watch([{ actual: { State: { Pid: NO_PROCESS } } }]);
  await look();
  assert.deepEqual(events, ["ended", "repair", "ended"]);
});
