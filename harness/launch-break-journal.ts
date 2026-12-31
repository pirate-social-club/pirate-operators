import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createJSON, hash, privateDirectory, rawDigest, safeId, syncDirectory } from "../deploy/linux/backend-state.ts";
import { collectorSelector, type CollectorRevisions } from "../packages/recognition/collector-selection.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { readPrivateBytes, readPrivateText } from "../deploy/linux/installed-records.ts";
import { insist } from "../packages/community/common.ts";

// Keep the lock on the directory descriptor until the last operation returns.
// Only hashes, operation names and transitions belong in this journal.
type Policy = "once" | "repeat" | "recover";
export type Step = (
  name: string, policy: Policy, act: (recovering: boolean) => Promise<void>,
  evidence?: () => Promise<string>, before?: () => Promise<void>,
) => Promise<void>;

// A lost issuer reply may leave a complete, immutable set. Verify the very
// bytes used as journal evidence even when replay skips the signing action.
export async function journalCollector(step: Step, path: string,
  input: Omit<Parameters<typeof collectorSelector>[0], "collector">, config: CommunityConfig, issue: () => Promise<void>) {
  let saved: CollectorRevisions | undefined;
  await step("sign-collector", "recover", async () => {
    const exists = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!exists) await issue();
  }, async () => {
    const bytes = await readPrivateBytes(path, 65536);
    const collector: CollectorRevisions = JSON.parse(bytes.toString("utf8"));
    insist(collectorSelector({ ...input, collector })(config), "collector_selection_required", 409);
    saved = collector;
    return hash(bytes);
  });
  insist(saved, "collector_selection_required", 409);
  return saved;
}

// Tools that take over are one line of the chain, and no step. Before the package
// is done, the first tools go on alone.
const successorLine = '{"name":"successor-tools","phase":"use",', successorAfter = "package";

export async function withBreakJournal(directory: string, pin: string, run: (step: Step) => Promise<void>, successor?: string) {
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
    // The steps count without the successor's line, so that they resume as before.
    // Their chain runs through it: `at` steps lie before it.
    const taken = rows.findIndex(line => line.startsWith(successorLine)), at = taken < 0 ? rows.length : taken;
    insist(taken < 0 || successor !== undefined, "break_successor_required", 409);
    let use: string | undefined;
    if (successor !== undefined) {
      insist(rawDigest(successor), "break_successor_invalid");
      let last = pin, ready = false;
      for (const line of rows.slice(0, at)) {
        const { name, phase, previous } = JSON.parse(line);
        insist(previous === last, "break_evidence_changed");
        ready ||= name === successorAfter && phase === "done";
        last = hash(line);
      }
      insist(ready, "break_successor_too_early", 409);
      use = successorLine + JSON.stringify({ digest: successor, previous: last }).slice(1);
      if (taken >= 0) insist(rows.splice(taken, 1)[0] === use, "break_successor_changed", 409);
    }
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW |
      (contents === null && !unbegun ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
    try {
      const info = await file.stat();
      insist(info.nlink === 1 && (info.mode & 0o777) === 0o600, "break_private_journal_required");
      if (unbegun) await file.truncate(0);
      let previous = pin, cursor = 0;
      const append = async (line: string) => {
        await file.writeFile(line + "\n");
        await file.sync();
        await syncDirectory(directory);
      };
      if (use !== undefined && taken < 0) await append(use);
      async function transition(name: string, phase: string, digest = "") {
        const line = JSON.stringify({ name, phase, digest, previous });
        if (cursor < rows.length) {
          insist(rows[cursor++] === line, "break_evidence_changed");
          previous = hash(use !== undefined && cursor === at ? use : line);
        } else {
          await append(line);
          previous = hash(line);
        }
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
