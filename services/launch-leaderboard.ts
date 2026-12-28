import { zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { bytes32, canonical, insist } from "../packages/community/common.ts";
import { RECORDS_EPOCH_START, periodOf, type SongKey } from "../packages/protocol/records.ts";
import { D1Store } from "./storage.ts";

type Activity = "study" | "karaoke" | "dance";
export interface LaunchReference {
  activity: Activity;
  /** Stable digest of the lesson, ticket or review ID, independent of revision. */
  id: Hex;
}

interface LaunchConfig extends Omit<SongKey, "postId"> {
  launchAt: number;
  policies: ReadonlyMap<Hex, Activity>;
}

// Private host port. Only the authoritative reader can supply these decisions.
// Version orders observations, including withdrawals and canonical replacements.
export type LaunchObservation = LaunchReference & {
  song: SongKey;
  learner: Address;
  version: number;
  verified: true;
} & (
  | { outcome: "pending" }
  | ({
      outcome: "qualified" | "ineligible" | "invalidated" | "pre-policy";
      policy: Hex;
      evidence: Hex;
    } & (
      | { activity: "study"; completedAt: number }
      | { activity: "karaoke"; performanceEndedAt: number }
      | { activity: "dance"; trustedSubmittedAtMs: number }
    ))
);

interface Snapshot {
  complete: boolean;
  evaluatedAt: number;
  postId?: Hex;
  /** When supplied, require exact agreement in the same read used to rank. */
  replay?: readonly LaunchObservation[];
  viewer: Address | null;
  handles: ReadonlyMap<string, string | null>;
}

interface Standing {
  rank: number;
  current: number;
  handle: string;
}
type Board =
  | { kind: "signed-out" | "unavailable" }
  | { kind: "ready"; rows: Standing[];
      viewer?: Standing & { days: number; best: number; week: boolean[] } };

interface Credit extends LaunchReference {
  postId: Hex;
  learner: Address;
  version: number;
  outcome: LaunchObservation["outcome"];
  at: number | null;
  policy: Hex | null;
  evidence: Hex | null;
}

function address(value: Address): Address {
  insist(typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value) &&
    value.toLowerCase() !== zeroAddress, "invalid_leaderboard_address");
  return value.toLowerCase() as Address;
}

function timestamp(value: number) {
  insist(Number.isSafeInteger(value) && value >= 0, "invalid_leaderboard_time");
  return value;
}

function validate(row: Credit, config: LaunchConfig) {
  insist(["study", "karaoke", "dance"].includes(row.activity) &&
    Number.isSafeInteger(row.version) && row.version > 0 &&
    address(row.learner) === row.learner, "invalid_leaderboard_credit");
  bytes32(row.id);
  bytes32(row.postId);
  if (row.outcome === "pending") {
    insist(row.at === null && row.policy === null && row.evidence === null, "invalid_pending_credit");
    return;
  }
  insist(row.at !== null && ["qualified", "ineligible", "invalidated", "pre-policy"].includes(row.outcome),
    "invalid_leaderboard_decision");
  timestamp(row.at);
  bytes32(row.evidence);
  insist(row.outcome === "pre-policy" ? row.policy === zeroHash :
    config.policies.get(bytes32(row.policy)) === row.activity, "unknown_leaderboard_policy");
}

function credit(input: LaunchObservation, config: LaunchConfig): Credit {
  const { song, activity, id, version, outcome } = input;
  insist(input.verified === true && song.chainId === config.chainId &&
    address(song.posts) === address(config.posts) && song.communityId === config.communityId, "unverified_leaderboard_source");
  const row: Credit = {
    activity, id, postId: song.postId, learner: address(input.learner), version, outcome,
    at: null, policy: null, evidence: null,
  };
  if (input.outcome !== "pending") {
    row.at = input.activity === "study" ? input.completedAt :
      input.activity === "karaoke" ? input.performanceEndedAt :
      Math.floor(timestamp(input.trustedSubmittedAtMs) / 1000);
    row.policy = input.policy;
    row.evidence = input.evidence;
  }
  validate(row, config);
  return row;
}

/** Where one community's counted days are kept. */
export const launchDayPrefix = (config: Omit<SongKey, "postId">) =>
  `launchDay:v1:${config.chainId}:${address(config.posts)}:${bytes32(config.communityId)}:`;

/** Disabled until the host supplies a verified reader and complete launch coverage. */
export function launchLeaderboard(
  db: D1Database,
  config: LaunchConfig,
  verify: (ref: LaunchReference) => Promise<LaunchObservation>,
) {
  insist(config.chainId === 6343 && timestamp(config.launchAt) >= RECORDS_EPOCH_START &&
    config.policies.size > 0, "invalid_leaderboard_configuration");
  const prefix = launchDayPrefix(config);
  const key = (ref: LaunchReference) => prefix + ref.activity + ":" + bytes32(ref.id);
  const store = new D1Store(db, 0, "karaoke_state");

  async function reconcile(ref: LaunchReference) {
    const { activity, id } = ref;
    const next = credit(await verify({ activity, id }), config);
    insist(next.activity === activity && next.id === id, "leaderboard_reference_mismatch");
    await store.update<Credit>(key(next), previous => {
      if (previous === undefined) return next;
      validate(previous, config);
      insist(key(previous) === key(next) && previous.learner === next.learner &&
        previous.postId === next.postId, "leaderboard_identity_mismatch");
      if (previous.version !== next.version) return previous.version > next.version ? previous : next;
      if (previous.outcome === next.outcome && previous.at === next.at &&
          previous.evidence === next.evidence && previous.policy === next.policy) return previous;
      // Do not let either copy win by arrival order. Require a newer observation.
      return { ...next, outcome: "pending", at: null, evidence: null, policy: null };
    });
  }

  async function credits(postId?: Hex) {
    // A single primary-key range read keeps unrelated community state out.
    const rows = await db.prepare(`SELECT key, value FROM karaoke_state WHERE key >= ? AND key < ?
      ${postId === undefined ? "" : "AND json_extract(value,'$.postId')=?"} ORDER BY key`)
      .bind(prefix, prefix + "\uffff", ...(postId === undefined ? [] : [postId])).all<{ key: string; value: string }>();
    insist(rows.success, "leaderboard_read_failed");
    return rows.results.map(({ key: storedKey, value }) => {
      const row = JSON.parse(value) as Credit;
      validate(row, config);
      insist(key(row) === storedKey, "invalid_leaderboard_key");
      return row;
    });
  }

  async function songCredits(postId?: Hex, replay?: readonly LaunchObservation[]) {
    const rows = await credits(postId);
    if (replay !== undefined) {
      const expected = new Map<string, string>();
      for (const item of replay) {
        const row = credit(item, config);
        insist(row.postId === postId && !expected.has(key(row)), "invalid_song_replay");
        expected.set(key(row), canonical(row));
      }
      insist(rows.length === expected.size && rows.every(row => expected.get(key(row)) === canonical(row)),
        "unreconciled_song");
    }
    return rows;
  }

  async function pending(): Promise<LaunchReference[]> {
    return (await credits()).filter(row => row.outcome === "pending").map(({ activity, id }) => ({ activity, id }));
  }

  async function read(view: Snapshot): Promise<Board> {
    if (view.viewer === null) return { kind: "signed-out" };
    try {
      insist(view.complete === true && timestamp(view.evaluatedAt) >= config.launchAt,
        "incomplete_leaderboard");
      if (view.postId !== undefined) bytes32(view.postId);
      const days = new Map<Address, Set<number>>();
      for (const row of await songCredits(view.postId, view.replay)) {
        if (view.handles.get(row.learner) === null) continue;
        if (row.outcome === "pending") return { kind: "unavailable" };
        if (row.outcome !== "qualified" || row.at === null ||
            row.at < config.launchAt || row.at > view.evaluatedAt) continue;
        const periods = days.get(row.learner) ?? new Set<number>();
        periods.add(periodOf(row.at));
        days.set(row.learner, periods);
      }
      return standings(days, periodOf(view.evaluatedAt), address(view.viewer), view.handles);
    } catch {
      return { kind: "unavailable" };
    }
  }
  /** Every one of these results is now stored exactly as it was verified. */
  async function confirmReplay(postId: Hex, replay: readonly LaunchObservation[]) {
    for (const item of replay) {
      const row = credit(item, config);
      insist(row.postId === bytes32(postId) &&
        canonical(await store.get<Credit>(key(row)) ?? null) === canonical(row), "unreconciled_song");
    }
  }

  /** The learner's streak for the song, only when exactly this result earned today. */
  async function earned(ref: LaunchReference, learner: Address, evaluatedAt: number) {
    const own = await store.get<Credit>(key(ref));
    const today = periodOf(timestamp(evaluatedAt));
    if (own?.outcome !== "qualified" || own.at === null || own.learner !== address(learner) ||
        own.at < config.launchAt || periodOf(own.at) !== today) return null;
    const days = new Set<number>();
    for (const row of await songCredits(own.postId)) {
      if (row.learner !== own.learner || row.outcome !== "qualified" || row.at === null || row.at < config.launchAt) continue;
      const period = periodOf(row.at);
      if (period === today && (row.at < own.at || (row.at === own.at && key(row) < key(own)))) return null;
      if (period <= today) days.add(period);
    }
    const board = standings(new Map([[own.learner, days]]), today, own.learner, new Map([[own.learner, "member"]]));
    if (board.kind !== "ready" || !board.viewer) return null;
    return { postId: own.postId, current: board.viewer.current, week: board.viewer.week, today: (today + 6) % 7 };
  }
  return { reconcile, pending, read, confirmReplay, earned };
}

// Same ordering and viewer week as the launch page, without converting
// private decisions into public learning results.
function standings(
  days: Map<Address, Set<number>>,
  today: number,
  viewer: Address,
  handles: Snapshot["handles"],
): Board {
  const sorted = [...days].map(([learner, periods]) => {
    const handle = handles.get(learner)?.trim();
    insist(handle && !/0x[0-9a-f]{6,}/i.test(handle), "unsafe_leaderboard_handle");
    let previous = -2, run = 0, best = 0;
    for (const period of [...periods].sort((a, b) => a - b)) {
      run = period === previous + 1 ? run + 1 : 1;
      best = Math.max(best, run);
      previous = period;
    }
    const current = previous >= today - 1 ? run : 0;
    return { learner, handle, periods, best, current };
  }).sort((a, b) => b.current - a.current || b.best - a.best || a.learner.localeCompare(b.learner));

  const board: Board = { kind: "ready", rows: [] };
  let rank = 0;
  for (const [index, row] of sorted.entries()) {
    const previous = sorted[index - 1];
    if (!previous || row.current !== previous.current || row.best !== previous.best) rank = index + 1;
    const standing = { rank, current: row.current, handle: row.handle };
    if (index < 8) board.rows.push(standing);
    if (row.learner === viewer) {
      const monday = today - (today + 6) % 7;
      board.viewer = { ...standing, best: row.best, days: row.periods.size,
        week: Array.from({ length: 7 }, (_, i) => row.periods.has(monday + i)) };
    }
  }
  return board;
}
