/** What the community controller changed about a published song on this site:
 * its shown title, its artist, or that it is withdrawn. The artist can also
 * come with the upload; the manifest has no place for one.
 *
 * The signed manifest and the chain never change, so every reader applies this
 * after a song is proved. Only changed songs have a row. The rows share
 * karaoke_state, so an installed community needs no migration. */
import { accountSession, authenticatedWrite, sessionOrigin } from "../packages/community/accounts.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  exact,
  insist,
  jsonBody,
  object,
  text,
} from "../packages/community/common.ts";
import { acceptedChange, keepsPublicationOrder } from "../packages/community/publication-order.ts";
import { editableSongDraft, sameSongRevision } from "../packages/community/song-artwork-version.ts";
import { ownedSubmission } from "../packages/community/submissions.ts";
import type { DanceFence } from "../packages/dance/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { CommunityProfilePorts } from "./community-profiles.ts";

export interface SongChange {
  title?: string;
  titledAt?: number;
  artist?: string | null;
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

/** Keeps the artist of a song that its poster has not sent yet; empty takes it
 * away. Afterwards only the operator changes it, with the title. */
export async function saveUploadArtist(
  db: D1Database,
  communityId: string,
  accountId: string,
  submissionId: string,
  input: unknown,
  expected: string | null = null,
) {
  const body = object(input);
  exact(body, ["artist"]);
  const artist = text(body.artist, 200).trim(),
    { post_id: postId } = await ownedSubmission(db, submissionId, accountId),
    revision = crypto.randomUUID();
  // Only this batch can have written this revision. A stale, sealed or
  // cleanup-owned row changes neither the upload nor the display override.
  const [, write] = await db.batch([
    db.prepare(
      `UPDATE media_submissions SET metadata_json=json_set(metadata_json,
        '$.draftChoices.revision',?,'$.draftChoices.artistRemoved',?)
       WHERE ${editableSongDraft} AND ${sameSongRevision}`,
    ).bind(revision, artist ? 0 : 1, submissionId, accountId, expected, expected),
    db.prepare(
      `INSERT INTO karaoke_state(key,value) SELECT ?,?
       WHERE EXISTS (SELECT 1 FROM media_submissions
         WHERE ${editableSongDraft} AND json_extract(metadata_json,'$.draftChoices.revision')=?)
       ON CONFLICT(key) DO UPDATE SET value=json_patch(karaoke_state.value,excluded.value)`,
    ).bind(prefix(communityId) + postId, JSON.stringify({ artist: artist || null }), submissionId, accountId, revision),
  ]);
  insist(write!.meta.changes, expected === null ? "artist_already_final" : "song_choices_changed", 409);
  return { artist, ...(expected !== null ? { revision } : {}) };
}

/** Holds while this song is not withdrawn. */
export function songShownFence(communityId: string, postId: string): DanceFence {
  return {
    sql: "NOT EXISTS(SELECT 1 FROM karaoke_state WHERE key=? AND json_extract(value,'$.withdrawnAt') IS NOT NULL)",
    values: [prefix(communityId) + postId],
  };
}

const route = /^\/api\/operator\/songs\/(0x[0-9a-f]{64})\/(title|withdraw)$/;

/** GET /api/operator/songs/:postId/withdraw; POST .../title and .../withdraw. */
export async function songChangeApi(
  request: Request,
  {
    db,
    context,
    freshConfiguration,
    now = Date.now,
  }: Pick<CommunityProfilePorts, "db" | "context" | "now"> & {
    freshConfiguration?: () => Promise<Pick<CommunityConfig, "chainId" | "postsContract" | "communityId" | "controller">>;
  },
) {
  const url = new URL(request.url),
    match = route.exec(url.pathname);
  if (!match) return null;
  const postId = match[1]! as `0x${string}`,
    renaming = match[2] === "title";
  insist(!url.search && (request.method === "POST" || (!renaming && request.method === "GET")), "not_found", 404);
  if (request.method === "GET") {
    await accountSession(request, db, context);
    insist(freshConfiguration, "fresh_community_authority_required", 503);
    const config = await freshConfiguration();
    insist((await accountSession(request, db, context)).wallet.toLowerCase() === config.controller.toLowerCase(), "song_operator_required", 403);
    const info = await db.prepare(
      `SELECT EXISTS(SELECT 1 FROM public_post_revisions WHERE community_id=? AND post_id=? AND quarantined=0) AS known,
        EXISTS(SELECT 1 FROM karaoke_state WHERE key=? AND json_extract(value,'$.withdrawnAt') IS NOT NULL) AS withdrawn,
        EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='community_media') AS hasMedia`,
    ).bind(context.communityId, postId, prefix(context.communityId) + postId)
      .first<{ known: number; withdrawn: number; hasMedia: number }>();
    insist(info && info.known, "public_song_not_found", 404);
    if (info.withdrawn || !info.hasMedia) return { videos: 0 };
    const key = songKeyOf({ chainId: config.chainId, posts: config.postsContract, communityId: context.communityId, postId });
    const row = await db.prepare(
      `SELECT COUNT(*) AS videos FROM community_media WHERE community_id=? AND purpose='public-feed' AND state='ready'
        AND expires_at>? AND NOT ${isBlocked("account_id")}
        AND (json_extract(body,'$.publicSong.postId')=? OR json_extract(body,'$.songKey')=?)`,
    ).bind(context.communityId, now(), postId, key).first<{ videos: number }>();
    return { videos: Number(row?.videos ?? 0) };
  }
  const session = await authenticatedWrite(request, db, context),
    body = await jsonBody(request, 4096);
  exact(body, renaming ? ["title", ...("artist" in body ? ["artist"] : [])] : []);
  // The same limit as a title that is posted.
  const title = renaming ? text(body.title, 200).trim() : undefined;
  insist(title !== "", "invalid_post_text");
  const artist = "artist" in body ? text(body.artist, 200).trim() : undefined;

  insist(freshConfiguration, "fresh_community_authority_required", 503);
  const controller = (await freshConfiguration()).controller.toLowerCase();
  insist(
    session.wallet.toLowerCase() === controller,
    "song_operator_required",
    403,
  );

  // Recheck the session and binding after the authority read. Each action
  // keeps what the other one stored, and the first withdrawal keeps its time.
  const at = now(),
    change: SongChange = renaming
      ? { title, titledAt: at, ...(artist === undefined ? {} : { artist: artist || null }) }
      : { withdrawnAt: at },
    ordered = await keepsPublicationOrder(db),
    [result] = await db.batch([
      db.prepare(
        `INSERT INTO karaoke_state(key,value) SELECT ?,?
       WHERE EXISTS (SELECT 1 FROM public_post_revisions
           WHERE community_id=? AND post_id=? AND quarantined=0)
         AND EXISTS (SELECT 1 FROM community_sessions s
           JOIN credential_bindings b ON b.binding_id=s.binding_id AND b.account_id=s.account_id
           JOIN application_identity i ON i.id=1 AND i.community_id=s.community_id AND i.community_origin=?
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
        context.origin,
        session.session_hash,
        session.account_id,
        session.binding_id,
        session.csrf_token,
        context.communityId,
        sessionOrigin(request, context),
        at,
        controller,
      ),
      ...(ordered ? [acceptedChange(db, context.communityId, postId)] : []),
    ]);
  if (!result!.meta.changes) {
    await authenticatedWrite(request, db, context);
    insist(false, "public_song_not_found", 404);
  }
  return renaming ? { postId, title } : { postId, withdrawn: true };
}
