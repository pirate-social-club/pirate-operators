// What song trivia must still know after one of its databases came back from
// an older copy: the highest controller revision, the order of each song that
// trivia used, and every paid call. One private file beside the job ledger,
// replaced as a whole. No backup, copy or return of a community carries it.
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { requireJob, TriviaFault } from "../../services/song-trivia-machine.ts";
import type { AcceptedOrder } from "../../services/trivia-publication-order.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { readPrivateJSON } from "./installed-records.ts";
import { replacePrivateFile } from "./web2-paired-page.ts";

export interface WitnessedCall {
  post: string;
  /** UTC day and cents of the reservation. It counts in full, whatever the call cost. */
  day: number;
  cents: number;
  calls: number;
  /** When the latest call was sent. */
  at: number;
  /** The key's total at the provider before the first call, in nano-USD, and that key. */
  before: number | null;
  router: number;
  open: boolean;
  /** After a settlement: the most the lost call can have cost. Null if nobody can tell. */
  charged?: number | null;
}
interface Witness {
  schema: "pirate.trivia-witness/1";
  community: string;
  controller: string;
  songs: Record<string, AcceptedOrder>;
  calls: Record<string, WitnessedCall>;
}

const name = "witness.json", limit = 8_000_000;
// A browser can repeat an unanswered request. After this time none still does.
const keptDays = 30;

export async function openTriviaWitness({ root, lease, community }: { root: string; lease: Pick<OperationLease, "assertHeld">; community: string }) {
  const directory = join(root, "community-trivia");
  await mkdir(directory, { mode: 0o700, recursive: true });
  await privateDirectory(directory);
  let state: Witness;
  try {
    state = await readPrivateJSON<Witness>(join(directory, name), limit);
    requireJob(state.schema === "pirate.trivia-witness/1" && state.community === community &&
      /^(0|[1-9]\d{0,19})$/.test(state.controller) && state.songs && state.calls, "corrupt");
  } catch (error) {
    // It is written before the ledger exists. A ledger without it lost it.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existsSync(join(directory, "jobs.db"))) throw new TriviaFault("corrupt");
    state = { schema: "pirate.trivia-witness/1", community, controller: "0", songs: {}, calls: {} };
    await lease.assertHeld();
    await replacePrivateFile(directory, name, JSON.stringify(state));
  }
  // One write at a time. Memory follows the file, so nothing acts on a fact
  // that a power cut could still take back.
  let tail: Promise<unknown> = Promise.resolve();
  function change(edit: (draft: Witness) => boolean | void) {
    const task = tail.then(async () => {
      const draft = structuredClone(state);
      if (edit(draft) === false) return;
      await lease.assertHeld();
      const bytes = JSON.stringify(draft);
      requireJob(Buffer.byteLength(bytes) <= limit, "storage");
      await replacePrivateFile(directory, name, bytes);
      state = draft;
    });
    tail = task.catch(() => {});
    return task;
  }
  return {
    controller: () => state.controller,
    /** Raises the floor. A lower revision is an old answer of the Directory. */
    raiseController: (revision: string) => change(draft => {
      requireJob(BigInt(revision) >= BigInt(draft.controller), "denied");
      if (draft.controller === revision) return false;
      draft.controller = revision;
    }),
    song: (post: string): AcceptedOrder | undefined => state.songs[post],
    /** The site commits first and this follows. A stop in between leaves the site
     * ahead, and the next look catches up. A site that is behind was restored: its
     * song waits until an owner's later edits make its order longer than this one. */
    accept: (post: string, seen: AcceptedOrder) => change(draft => {
      const known = draft.songs[post];
      if (known) {
        requireJob(known.submission === seen.submission && known.inputHash === seen.inputHash &&
          known.transaction === seen.transaction && known.blockHash === seen.blockHash &&
          known.blockNumber === seen.blockNumber && !known.changes.at(-1)?.withdrawn, "denied");
        const same = known.changes.every((entry, i) => entry.eventId === seen.changes[i]?.eventId);
        requireJob(same || seen.changes.length > known.changes.length, "denied");
        if (same && seen.changes.length === known.changes.length) return false;
      }
      draft.songs[post] = seen;
    }),
    call: (id: string): WitnessedCall | undefined => state.calls[id],
    calls: () => Object.entries(state.calls),
    /** On disk before the call is sent. */
    sending: (id: string, entry: Omit<WitnessedCall, "open">) => change(draft => {
      draft.calls[id] = { ...entry, before: draft.calls[id]?.before ?? entry.before, open: true };
      for (const [other, { open, day }] of Object.entries(draft.calls))
        if (!open && day < entry.day - keptDays) delete draft.calls[other];
    }),
    settled: (id: string, charged?: number | null) => change(draft => {
      const entry = draft.calls[id];
      if (!entry?.open) return false;
      entry.open = false;
      if (charged !== undefined) entry.charged = charged;
    }),
    reserved: (day: number) => Object.values(state.calls).reduce((sum, entry) => sum + (entry.day === day ? entry.cents : 0), 0),
    drain: () => tail,
  };
}
export type TriviaWitness = Awaited<ReturnType<typeof openTriviaWitness>>;
