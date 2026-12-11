import type { Hex } from "viem";
import { canonical } from "./common.ts";
import type { ConfigurationLog } from "./directory-reader.ts";
import type { Web2DirectoryProfile } from "./web2-directory.ts";

/** Where a completed, authenticated Directory read ended and the exact events
 * it proved. It narrows the next event search and carries no authority: the
 * reader proves the block hash, every retained receipt and the current contract
 * revision again before it answers. */
export interface Web2HistoryCheckpoint {
  readonly through: bigint;
  readonly blockHash: Hex;
  readonly logs: readonly ConfigurationLog[];
}
export interface Web2HistoryCheckpoints {
  load(profile: Web2DirectoryProfile): Web2HistoryCheckpoint | undefined;
  /** A later verified block replaces an earlier one, never the reverse. */
  save(profile: Web2DirectoryProfile, checkpoint: Web2HistoryCheckpoint): void;
  discard(profile: Web2DirectoryProfile): void;
}

/** In-process only. Nothing is serialized, so nothing untrusted is ever loaded. */
export function memoryWeb2HistoryCheckpoints(
  entries = 64,
): Web2HistoryCheckpoints {
  const saved = new Map<string, Web2HistoryCheckpoint>();
  const key = (profile: Web2DirectoryProfile) =>
    canonical({ ...profile, deploymentBlock: String(profile.deploymentBlock) });
  return {
    load: (profile) => saved.get(key(profile)),
    save(profile, checkpoint) {
      const id = key(profile),
        previous = saved.get(id);
      if (previous && previous.through >= checkpoint.through) return;
      saved.delete(id);
      saved.set(
        id,
        Object.freeze({
          ...checkpoint,
          logs: Object.freeze([...checkpoint.logs]),
        }),
      );
      for (const oldest of saved.keys()) {
        if (saved.size <= entries) break;
        saved.delete(oldest);
      }
    },
    discard(profile) {
      saved.delete(key(profile));
    },
  };
}
