/** What the community controller changed about a published song on this site:
 * its shown title, or that it is withdrawn.
 *
 * The signed manifest and the chain never change, so every reader applies this
 * after a song is proved. Only changed songs have a row. The rows share
 * karaoke_state, so an installed community needs no migration. */
import { authenticatedWrite } from "../packages/community/accounts.ts";
import {
  exact,
  insist,
  jsonBody,
  text,
} from "../packages/community/common.ts";
import type { DanceFence } from "../packages/dance/contracts.ts";
import type { CommunityProfilePorts } from "./community-profiles.ts";

export interface SongChange {
  title?: string;
  titledAt?: number;
  withdrawnAt?: number;
}

/** The row's key in SQL, for a query that already names the song's columns. */
export const songChangeKey = (communityId: string, postId: string) =>
  `'publicSong:'||${communityId}||':'||${postId}`;
const prefix = (communityId: string) => `publicSong:${communityId}:`;

/** Every changed song of this community, by post. */
export async function songChanges(db: D1Database, communityId: string) {
  const from = prefix(communityId),
    { results } = await db
      .withSession("first-primary")
      .prepare("SELECT key,value FROM karaoke_state WHERE key>=? AND key<?")
      .bind(from, from.slice(0, -1) + ";")
      .all<{ key: string; value: string }>();
  return new Map(
    results.map((row) => [
      row.key.slice(from.length),
      JSON.parse(row.value) as SongChange,
    ]),
  );
}

export async function songChange(
  db: D1Database,
  communityId: string,
  postId: string,
): Promise<SongChange> {
  const row = await db
    .withSession("first-primary")
    .prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(prefix(communityId) + postId)
    .first<{ value: string }>();
  return row ? (JSON.parse(row.value) as SongChange) : {};
}

/** Holds while this song is not withdrawn. */
export function songShownFence(communityId: string, postId: string): DanceFence {
  return {
    sql: "NOT EXISTS(SELECT 1 FROM karaoke_state WHERE key=? AND json_extract(value,'$.withdrawnAt') IS NOT NULL)",
    values: [prefix(communityId) + postId],
  };
}

const route = /^\/api\/operator\/songs\/(0x[0-9a-f]{64})\/(title|withdraw)$/;

/** POST /api/operator/songs/:postId/title and /withdraw. */
export async function songChangeApi(
  request: Request,
  {
    db,
    context,
    freshController,
    now = Date.now,
  }: Pick<CommunityProfilePorts, "db" | "context" | "freshController" | "now">,
) {
  const url = new URL(request.url),
    match = route.exec(url.pathname);
  if (!match) return null;
  insist(request.method === "POST" && !url.search, "not_found", 404);
  const session = await authenticatedWrite(request, db, context),
    body = await jsonBody(request, 4096),
    postId = match[1]!,
    renaming = match[2] === "title";
  exact(body, renaming ? ["title"] : []);
  // The same limit as a title that is posted.
  const title = renaming ? text(body.title, 200).trim() : undefined;
  insist(title !== "", "invalid_post_text");

  insist(freshController, "fresh_community_authority_required", 503);
  const controller = (await freshController()).toLowerCase();
  insist(
    session.wallet.toLowerCase() === controller,
    "song_operator_required",
    403,
  );

  // Recheck the session and binding after the authority read. Each action
  // keeps what the other one stored, and the first withdrawal keeps its time.
  const at = now(),
    change: SongChange = renaming
      ? { title, titledAt: at }
      : { withdrawnAt: at },
    result = await db
      .prepare(
        `INSERT INTO karaoke_state(key,value) SELECT ?,?
       WHERE EXISTS (SELECT 1 FROM public_post_revisions
           WHERE community_id=? AND post_id=? AND quarantined=0)
         AND EXISTS (SELECT 1 FROM community_sessions s
           JOIN credential_bindings b ON b.binding_id=s.binding_id AND b.account_id=s.account_id
           JOIN application_identity i ON i.id=1 AND i.community_id=s.community_id AND i.community_origin=s.community_origin
           WHERE s.session_hash=? AND s.account_id=? AND s.binding_id=? AND s.csrf_token=?
             AND s.community_id=? AND s.community_origin=? AND s.expires_at>?
             AND b.namespace='moss' AND b.network=6343 AND b.subject=?)
       ON CONFLICT(key) DO UPDATE SET value=${
         renaming
           ? `json_patch(karaoke_state.value,excluded.value)
         WHERE json_extract(karaoke_state.value,'$.withdrawnAt') IS NULL`
           : "json_patch(excluded.value,karaoke_state.value)"
       }`,
      )
      .bind(
        prefix(context.communityId) + postId,
        JSON.stringify(change),
        context.communityId,
        postId,
        session.session_hash,
        session.account_id,
        session.binding_id,
        session.csrf_token,
        context.communityId,
        context.origin,
        at,
        controller,
      )
      .run();
  if (!result.meta.changes) {
    await authenticatedWrite(request, db, context);
    insist(false, "public_song_not_found", 404);
  }
  return renaming ? { postId, title } : { postId, withdrawn: true };
}
