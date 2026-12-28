import { isBlocked } from "../packages/community/blocks.ts";
import { isHeldProfileText } from "../packages/community-profile/store.ts";
import { insist } from "../packages/community/common.ts";

// Only independent deletion history can clear this hold. Ordinary return
// approvals and a fresh publication check say nothing about comment bodies.
export const discussionHoldKey = (community: string, post: string) =>
  `'communityReturn:songComments:'||${community}||':'||${post}`;
export const discussionOpen = `NOT EXISTS (SELECT 1 FROM karaoke_state WHERE key=${discussionHoldKey("?", "?")})`;
export function requireDiscussion(open: unknown) {
  insist(open === 1, "song_discussion_temporarily_unavailable", 503);
}

interface Votes { score: number; viewerVote: string | null; voteVersion: number }
interface Row extends Votes {
  id: string; parentId: string | null; authorId: string; handle: string;
  createdAt: number; body: string;
}

const visible = (row: string) => `${row}.body IS NOT NULL AND NOT ${isBlocked(row + ".account_id")}`;
const scores = `coalesce(sum(CASE WHEN NOT ${isBlocked("v.account_id")} THEN v.choice END),0) AS score,
  CASE max(CASE WHEN v.account_id=? THEN v.choice END) WHEN 1 THEN 'up' WHEN -1 THEN 'down' END AS viewerVote,
  coalesce(max(CASE WHEN v.account_id=? THEN v.version END),0) AS voteVersion`;

function checkRead(status: Record<string, unknown>) {
  insist(status.visible, "public_song_not_found", 404);
  insist(status.live, "session_required", 401);
  requireDiscussion(status.discussionOpen);
}

// This read must not query comment rows, counts, cursors or comment votes.
export async function readSongVotes(db: D1Database, community: string, post: string, account: string | undefined,
  state: D1PreparedStatement) {
  const [status, totals] = await db.batch<Record<string, unknown>>([
    state,
    db.prepare(`SELECT ${scores} FROM song_votes v WHERE v.community_id=? AND v.post_id=? AND v.target_id=?`)
      .bind(account ?? null, account ?? null, community, post, post),
  ]);
  checkRead(status.results[0]);
  const { score, viewerVote, voteVersion } = totals.results[0];
  return { conflict: !!status.results[0].conflict, summary: { score, viewerVote, voteVersion }, rows: undefined };
}

// Keep the position of a removed comment. Its text disappears, its replies
// still belong to their authors, and a cursor issued before removal works.
export async function readThread(db: D1Database, community: string, post: string, account: string | undefined,
  cursor: string, state: D1PreparedStatement) {
  const viewer = account ?? null;
  const [status, totals, comments] = await db.batch<Record<string, unknown>>([
    state,
    db.prepare(`SELECT ${scores},
      (SELECT count(*) FROM song_comments c WHERE c.community_id=? AND c.post_id=? AND ${visible("c")}) AS commentCount,
      (?='' OR EXISTS(SELECT 1 FROM song_comments WHERE community_id=? AND post_id=? AND id=?)) AS valid
      FROM song_votes v WHERE v.community_id=? AND v.post_id=? AND v.target_id=?`)
      .bind(viewer, viewer, community, post, cursor, community, post, cursor, community, post, post),
    db.prepare(`WITH page AS (
        SELECT * FROM song_comments c WHERE c.community_id=? AND c.post_id=? AND ${visible("c")}
          AND (coalesce(c.root_seq,c.seq),c.seq) > (
            SELECT coalesce(root_seq,seq,0),coalesce(seq,0) FROM (SELECT 1)
            LEFT JOIN song_comments ON id=?)
        ORDER BY coalesce(c.root_seq,c.seq),c.seq LIMIT 26
      )
      SELECT c.id, parent.id AS parentId, c.created_at AS createdAt, c.body, a.author_id AS authorId,
        coalesce(CASE WHEN p.display_name IS NOT NULL AND NOT ${isHeldProfileText("p.community_id", "p.account_id")} THEN p.display_name END,a.author_id) AS handle, ${scores}
      FROM page c JOIN community_accounts a ON a.account_id=c.account_id
      LEFT JOIN community_profiles p ON p.community_id=c.community_id AND p.account_id=c.account_id
      LEFT JOIN song_comments parent ON parent.id=c.parent_id AND ${visible("parent")}
      LEFT JOIN song_votes v ON v.community_id=c.community_id AND v.post_id=c.post_id AND v.target_id=c.id
      GROUP BY c.seq ORDER BY coalesce(c.root_seq,c.seq),c.seq`)
      .bind(community, post, cursor, viewer, viewer),
  ]);
  checkRead(status.results[0]);
  const { valid, score, viewerVote, voteVersion, commentCount } = totals.results[0];
  insist(valid, "invalid_cursor");
  const rows = comments.results.slice(0, 25) as unknown as Row[];
  return { conflict: !!status.results[0].conflict, summary: { score, viewerVote, voteVersion, commentCount }, rows,
    nextCursor: comments.results.length > 25 ? rows[24].id : null };
}
