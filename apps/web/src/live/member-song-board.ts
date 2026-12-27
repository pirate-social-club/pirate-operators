import type { SongLeaderboardScope } from "../shell/interfaces.ts";
import type { Leaderboard, Standing } from "../shell/leaderboard/projection.ts";
import { sameSongLeaderboardScope } from "../shell/song-leader-row.tsx";
import { expectedCommunityId, memberFetch, namedChatLease, namedGrant, publicService } from "./member-service.ts";
import type { CreateSongBoard } from "./song-actions.tsx";
import { createSongLeaderboard } from "./song-leaderboard.tsx";

/** Independent, immutable evidence for this named tab and publication. The
 * issuer must replace or withdraw it reactively, including on consent loss.
 * Neither a feed entry nor the standings response supplies this grant. */
export interface SongBoardAdmission {
  readonly verified: true;
  readonly scope: SongLeaderboardScope;
  readonly authority: string;
  readonly marker: string;
  readonly sessionGeneration: number;
  readonly expiresAt: number;
}

const unavailable = { kind: "unavailable" } as const;
const hash = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function standing(value: unknown): value is Standing {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<Standing>;
  return count(row.rank) && row.rank > 0 && count(row.current) &&
    typeof row.handle === "string" && !!row.handle && row.handle.trim() === row.handle &&
    !/0x[0-9a-f]{6,}|[\x00-\x1f\x7f]/i.test(row.handle);
}

// Preserve server order, including competition ranks and zero streaks.
// Reject the entire answer if any public or personal field is malformed.
function board(value: unknown): Leaderboard {
  if (!value || typeof value !== "object") return unavailable;
  const { kind, rows, viewer } = value as Record<string, unknown>;
  if (kind !== "ready" || !Array.isArray(rows) || rows.length > 8 ||
      Object.keys(value).length !== (viewer === undefined ? 2 : 3)) return unavailable;
  let previous: Standing | undefined;
  for (const [index, row] of rows.entries()) {
    if (!standing(row) || Object.keys(row).length !== 3 ||
        (row.rank !== index + 1 && row.rank !== previous?.rank) ||
        (previous && (previous.current < row.current ||
          (previous.rank === row.rank && previous.current !== row.current)))) return unavailable;
    previous = row;
  }
  if (viewer === undefined) return { kind, rows };
  if (!rows.length || !standing(viewer) || Object.keys(viewer).length !== 6 ||
      !("best" in viewer) || !count(viewer.best) || viewer.best < viewer.current ||
      !("days" in viewer) || !count(viewer.days) || viewer.days < viewer.best ||
      !("week" in viewer) || !Array.isArray(viewer.week) || viewer.week.length !== 7 ||
      !viewer.week.every(day => typeof day === "boolean")) return unavailable;
  return { kind, rows, viewer: { ...viewer, best: viewer.best, days: viewer.days, week: viewer.week } };
}

/** Only an explicitly admitted mount can supply this factory. */
export function memberSongBoard(admission: () => SongBoardAdmission | undefined): CreateSongBoard {
  return (selection, shell) => {
    let refused: string | undefined;
    return createSongLeaderboard((scope, page) => {
      const session = page.session;
      const guard = window.pirateAddressGuard;
      if (!publicService || typeof guard !== "function" || expectedCommunityId !== scope.communityId ||
          session?.authenticated !== true || session.blocked || session.communityId !== scope.communityId ||
          session.authorId !== scope.viewerId || !session.csrf || refused === session.csrf ||
          !count(session.expiresAt) || session.expiresAt <= Date.now() ||
          !count(session.expiresInMs) || !session.expiresInMs || !count(page.sessionGeneration) ||
          scope.chainId !== 6343 || typeof scope.posts !== "string" || !/^0x(?!0{40}$)[0-9a-f]{40}$/i.test(scope.posts) ||
          ![scope.postId, scope.communityId, scope.transactionHash, scope.viewerId]
            .every(id => typeof id === "string" && hash.test(id))) return;

      const lease = namedChatLease(session.csrf);
      const grant = admission();
      if (!lease || !grant?.authority || grant.authority !== namedGrant() || grant.verified !== true ||
          grant.marker !== session.csrf || grant.sessionGeneration !== page.sessionGeneration ||
          !count(grant.expiresAt) || !sameSongLeaderboardScope(grant.scope, scope)) return;
      const { marker, expiresAt } = grant;
      const current = () => {
        try {
          const tab = namedChatLease(marker);
          return tab?.signal === lease.signal && tab.until === lease.until &&
            guard === window.pirateAddressGuard && admission() === grant && grant.verified === true &&
            grant.authority === namedGrant() && grant.marker === marker && grant.expiresAt === expiresAt &&
            grant.sessionGeneration === page.sessionGeneration && sameSongLeaderboardScope(grant.scope, scope);
        } catch { return false; }
      };
      return {
        scope: grant.scope, verified: grant.verified, expiresAt: Math.min(grant.expiresAt, lease.until),
        current, signal: lease.signal,
        recheck() {
          // A session refresh can return the same marker. Never loop on a refusal.
          refused = grant.marker;
          shell.recheckSession();
        },
        async read(signal): Promise<Leaderboard> {
          if (!current() || signal.aborted) return unavailable;
          const response = await memberFetch("/api/posts/" + scope.postId + "/leaderboard", { signal });
          if (response.status === 401) return { kind: "signed-out" };
          if (response.status !== 200 || response.redirected ||
              !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) return unavailable;
          return board(await response.json());
        },
      };
    }, selection, shell);
  };
}
