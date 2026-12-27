import { resultPeriod } from "../../../../../packages/protocol/learning-results.ts";
import { RECORDS_EPOCH_START } from "../../../../../packages/protocol/records.ts";
import {
  learningBoard,
  type LearningPolicy,
} from "../../../../../packages/records/learning-board.ts";
import type { PublicResult } from "../../../../../packages/records/results-v2.ts";
import { safeAccountHandle } from "../reference/account-handle.ts";

export interface Standing {
  rank: number;
  handle: string;
  current: number;
}

export interface PersonalStanding extends Standing {
  best: number;
  days: number;
  week: readonly boolean[];
}

export type Leaderboard =
  | { kind: "unavailable" | "loading" | "signed-out" }
  | { kind: "ready"; rows: readonly Standing[]; viewer?: PersonalStanding };

type Song = PublicResult["result"]["song"];
interface BoardSnapshot {
  scope: Omit<Song, "postId"> & Partial<Pick<Song, "postId">>;
  launchAt: bigint;
  evaluatedAt: bigint;
  /** Only true after reconciliation through the evaluation head. */
  complete: boolean;
  /** Current revisions from the verified public reader, never private attempts. */
  results: readonly PublicResult[];
  policies: ReadonlyMap<`0x${string}`, LearningPolicy>;
  /** Lowercase learner to approved public handle. Null explicitly excludes a learner. */
  handles: ReadonlyMap<string, string | null>;
  /** Resolved from the authenticated binding, never a handle lookup. */
  viewer: string | null;
}

// Trusted read side only. Only the returned projection belongs on the page.
export function projectLeaderboard(input: BoardSnapshot): Leaderboard {
  if (input.viewer === null) return { kind: "signed-out" };
  const unavailable = { kind: "unavailable" } as const;
  const { launchAt, evaluatedAt, policies, scope } = input;
  if (!input.complete || !policies.size || launchAt < BigInt(RECORDS_EPOCH_START) ||
      evaluatedAt < launchAt) return unavailable;

  const today = resultPeriod(evaluatedAt);
  const results = input.results.filter(({ result: { song, completedAt } }) =>
    completedAt >= launchAt && completedAt <= evaluatedAt &&
    song.chainId === scope.chainId &&
    song.posts.toLowerCase() === scope.posts.toLowerCase() &&
    song.communityId.toLowerCase() === scope.communityId.toLowerCase() &&
    (scope.postId === undefined || song.postId.toLowerCase() === scope.postId.toLowerCase()),
  );
  const excluded = new Set<string>();
  for (const { verified, result, period } of results) {
    const learner = result.learner.toLowerCase();
    if (input.handles.get(learner) === null) {
      excluded.add(learner);
      continue;
    }
    if (!verified || period !== resultPeriod(result.completedAt) ||
        !policies.has(result.qualificationPolicy)) return unavailable;
  }

  const rows: Standing[] = [];
  const viewerId = input.viewer.toLowerCase();
  let viewer: PersonalStanding | undefined;
  for (const { learner, rank, current, best, days } of learningBoard(results, today, policies, excluded)) {
    if (rank === null) continue;
    const handle = safeAccountHandle(input.handles.get(learner));
    if (!handle) return unavailable;
    const standing = { rank, current, handle };
    if (rows.length < 8) rows.push(standing);
    if (learner !== viewerId) continue;

    // Period zero opens on Sunday at 17 UTC. A streak alone can't tell us
    // which earlier days in the week were earned before a break.
    const monday = today - (today + 6n) % 7n;
    const week = Array<boolean>(7).fill(false);
    for (const evidence of results) {
      if (evidence.result.learner.toLowerCase() !== learner || evidence.period < monday) continue;
      const index = Number(evidence.period - monday);
      if (!week[index]) week[index] = learningBoard([evidence], today, policies).length > 0;
    }
    viewer = { ...standing, best, days, week };
  }
  return { kind: "ready", rows, viewer };
}
