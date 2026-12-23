import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createJSON, hash, privateDirectory, rawDigest, safeId, syncDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateText } from "../deploy/linux/installed-records.ts";
import { insist } from "../packages/community/common.ts";

// Keep the lock on the directory descriptor until the last operation returns.
// Only hashes, operation names and transitions belong in this journal.
type Policy = "once" | "repeat" | "recover";
export type Step = (
  name: string, policy: Policy, act: (recovering: boolean) => Promise<void>,
  evidence?: () => Promise<string>, before?: () => Promise<void>,
) => Promise<void>;

export async function withBreakJournal(directory: string, pin: string, run: (step: Step) => Promise<void>) {
  await privateDirectory(directory);
  insist(rawDigest(pin), "break_pin_required");
  const lock = await open(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    execFileSync("/usr/bin/flock", ["--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd] });
    const path = join(directory, "break.jsonl");
    let contents = await readPrivateText(path).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    // A stop while the first line was written. No step can have begun before it,
    // and a step that cannot be repeated leaves its own file.
    const unbegun = contents !== null && !contents.includes("\n") &&
      !(await readdir(directory)).some(name => /^(started|sent|denied|held)-/.test(name));
    if (unbegun) contents = null;
    const rows = contents?.split("\n") ?? [""];
    insist(rows.pop() === "" && (contents === null || rows.length > 0), "break_torn_journal");
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW |
      (contents === null && !unbegun ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
    try {
      const info = await file.stat();
      insist(info.nlink === 1 && (info.mode & 0o777) === 0o600, "break_private_journal_required");
      if (unbegun) await file.truncate(0);
      let previous = pin, cursor = 0;
      async function transition(name: string, phase: string, digest = "") {
        const line = JSON.stringify({ name, phase, digest, previous });
        if (cursor < rows.length) {
          insist(rows[cursor++] === line, "break_evidence_changed");
        } else {
          await file.writeFile(line + "\n");
          await file.sync();
          await syncDirectory(directory);
        }
        previous = hash(line);
      }
      await transition("break", "start");
      const seen = new Set<string>();
      await run(async (name, policy, act, evidence, before) => {
        insist(safeId(name) && !seen.has(name), "break_order_invalid");
        seen.add(name);
        const started = cursor < rows.length;
        if (cursor + 1 >= rows.length) await before?.();
        await transition(name, policy);
        if (cursor === rows.length) {
          insist(!started || policy !== "once", "break_uncertain");
          // A shortened or missing log cannot authorize another irreversible call.
          if (!started && policy !== "repeat") await createJSON(directory, "started-" + name, { pin });
          await act(started && policy === "recover");
        }
        const digest = evidence ? await evidence() : "";
        insist(!evidence || rawDigest(digest), "break_digest_invalid");
        await transition(name, "done", digest);
      });
      insist(cursor === rows.length, "break_unexpected_history");
    } finally { await file.close(); }
  } finally { await lock.close(); }
}
