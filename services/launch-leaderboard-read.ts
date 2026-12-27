import { bytes32 } from "../packages/community/common.ts";
import type { SongKey } from "../packages/protocol/records.ts";
import { launchLeaderboard } from "./launch-leaderboard.ts";

type Read = ReturnType<typeof launchLeaderboard>["read"];
type SongSnapshot = Omit<Parameters<Read>[0], "postId"> & {
  song: SongKey;
  /** Recheck the evaluation head, coverage, readable song, login and attribution after the read. */
  stillCurrent(): Promise<boolean>;
};

/** Private installation inputs. Resolve only a currently readable song at one reconciled head. */
export interface SongLeaderboardHost {
  db: D1Database;
  config: Parameters<typeof launchLeaderboard>[1];
  snapshot(postId: SongKey["postId"]): Promise<SongSnapshot | null>;
}

function matches(scope: Omit<SongKey, "postId">, song: SongKey) {
  return song.chainId === scope.chainId && song.posts.toLowerCase() === scope.posts.toLowerCase() &&
    song.communityId === scope.communityId;
}

/** Disabled without a host. Share this board with the song row and its destination. */
export async function readSongLeaderboard(song: SongKey, host?: SongLeaderboardHost): ReturnType<Read> {
  const unavailable = { kind: "unavailable" } as const;
  try {
    if (!host || !matches(host.config, song)) return unavailable;
    // The service also supports community totals. Never let a missing post request them.
    const postId = bytes32(song.postId);
    const service = launchLeaderboard(host.db, host.config, async () => {
      throw new Error("read_only_leaderboard");
    });
    const view = await host.snapshot(postId);
    if (!view || !matches(host.config, view.song) || view.song.postId !== postId) return unavailable;

    const { complete, evaluatedAt, handles, viewer, replay } = view;
    const board = await service.read({ postId, complete, evaluatedAt, handles, viewer, replay });
    return await view.stillCurrent() === true ? board : unavailable;
  } catch {
    return unavailable;
  }
}
