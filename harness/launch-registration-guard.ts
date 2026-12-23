// Closes the registration service when the setup program can no longer do it.
// It runs in a session of its own, so a closed terminal or Ctrl-C does not end
// it. The setup program holds its input open; the end of that input means the
// program is gone. It cannot act while this computer is off or asleep.
import { execFile, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = (name: string) => fileURLToPath(new URL("./" + name, import.meta.url));

export function startGuard(o: { request: string; review: string; closeAtMs: number; log: string; env: NodeJS.ProcessEnv; everyMs?: number }) {
  const log = openSync(o.log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [here("launch-registration-guard.ts"), o.request, o.review,
      String(o.closeAtMs), String(o.everyMs ?? 15_000)], { detached: true, env: o.env, stdio: ["pipe", log, "ignore"] });
    child.on("error", () => {});
    child.stdin!.on("error", () => {});
    child.unref();
    (child.stdin as unknown as { unref(): void }).unref();
    return child.pid !== undefined;
  } finally { closeSync(log); }
}

async function guard(request: string, review: string, closeAtMs: number, everyMs: number) {
  const { journal } = JSON.parse(await readFile(request, "utf8")) as { journal: string };
  let alone = false, never = 0;
  for (const event of ["end", "close", "error"]) process.stdin.on(event, () => { alone = true; });
  process.stdin.resume();
  const say = (result: string) => process.stdout.write(JSON.stringify({ atMs: Date.now(), result }) + "\n");
  for (;;) {
    if (await lstat(join(journal, "disarmed.json")).catch(() => undefined)) return say("closed");
    if (alone || Date.now() >= closeAtMs) {
      const answer = await new Promise<string>(done => execFile(process.execPath,
        [here("enrollment-origin-cli.ts"), "disarm", request, review], { encoding: "utf8" }, (_error, stdout) => done(stdout)));
      let row: { phase?: string; error?: string } = {};
      try { row = JSON.parse(answer); } catch { /* Try again. */ }
      // The next look finds the record of the removal.
      if (row.phase !== "contained" && row.phase !== "closed") {
        say(/^[a-z0-9_]{1,96}$/.test(row.error ?? "") ? row.error! : "no_answer");
        // A command that the program started just before may still open it.
        never = ["missing_arm_intent", "arm_outcome_unknown_do_not_retry"].includes(row.error!) ? never + 1 : 0;
        if (alone && never >= 8) return say("never_opened");
        if (Date.now() > closeAtMs + 24 * 3600_000) return say("given_up");
        await setTimeout(everyMs);
      }
    } else await setTimeout(Math.min(everyMs, 2_000));
  }
}

if (import.meta.main) {
  const [request, review, closeAtMs, everyMs] = process.argv.slice(2);
  await guard(request!, review!, Number(closeAtMs), Number(everyMs));
  process.exit();
}
