import type { AccountSession, AuthContext } from "../community/accounts.ts";
import { isBlocked } from "../community/blocks.ts";
import { bytes32, hashJson, insist, token } from "../community/common.ts";
import type {
  ProfileMutation,
  ProfileMutationReceipt,
  PublicProfile,
} from "./contracts.ts";

type Row = {
  author_id: string;
  revision: number | null;
  display_name: string | null;
  bio: string | null;
  avatar_ref: string | null;
  cover_ref: string | null;
  return_held?: number;
};
const projection = (communityId: string, row: Row): PublicProfile => ({
  schema: "pirate.community-profile/1",
  communityId,
  authorId: row.author_id,
  revision: row.revision ?? 0,
  displayName: row.display_name,
  bio: row.bio,
  avatarRef: row.avatar_ref,
  coverRef: row.cover_ref,
  ...(row.return_held ? { returnHeld: true as const } : {}),
});
const RETURN_MEDIA_HOLD_PREFIX = "communityReturn:profileMedia:";
/** SQL expression for a returned profile picture hold key in karaoke_state. */
export const profileMediaHoldKey = (community: string, ref: string) =>
  `'${RETURN_MEDIA_HOLD_PREFIX}'||${community}||':'||${ref}`;
/** Whether the profile image ref in this SQL expression is withheld after return. */
export const isHeldProfileMedia = (community: string, ref: string) =>
  `EXISTS(SELECT 1 FROM karaoke_state profile_holds WHERE profile_holds.key=${profileMediaHoldKey(community, ref)})`;
const RETURN_TEXT_HOLD_PREFIX = "communityReturn:profileText:";
/** SQL expression for a returned profile text hold key in karaoke_state. */
export const profileTextHoldKey = (community: string, account: string) =>
  `'${RETURN_TEXT_HOLD_PREFIX}'||${community}||':'||${account}`;
/** Whether the profile display_name/bio in this SQL expression is withheld after return. */
export const isHeldProfileText = (community: string, account: string) =>
  `EXISTS(SELECT 1 FROM karaoke_state profile_text_holds WHERE profile_text_holds.key=${profileTextHoldKey(community, account)} AND CASE WHEN json_valid(profile_text_holds.value) THEN COALESCE(json_extract(profile_text_holds.value,'$.active'),1)<>0 ELSE 1 END)`;
const isHeldProfileTextReceipt = (
  community: string,
  account: string,
  revision: string,
) =>
  `EXISTS(SELECT 1 FROM karaoke_state profile_text_holds WHERE profile_text_holds.key=${profileTextHoldKey(community, account)} AND CASE WHEN json_valid(profile_text_holds.value) THEN COALESCE(json_extract(profile_text_holds.value,'$.active'),1)<>0 OR COALESCE(CAST(json_extract(profile_text_holds.value,'$.heldRevision') AS INTEGER),0)>=COALESCE(CAST(${revision} AS INTEGER),0) ELSE 1 END)`;
const visibleText = (column: "display_name" | "bio") =>
  `CASE WHEN p.${column} IS NOT NULL AND NOT ${isHeldProfileText("p.community_id", "p.account_id")} THEN p.${column} END AS ${column}`;
const ownerReturnHeld =
  `CASE WHEN p.account_id IS NOT NULL AND (${isHeldProfileText("p.community_id", "p.account_id")} OR (p.avatar_ref IS NOT NULL AND ${isHeldProfileMedia("p.community_id", "p.avatar_ref")}) OR (p.cover_ref IS NOT NULL AND ${isHeldProfileMedia("p.community_id", "p.cover_ref")})) THEN 1 ELSE 0 END AS return_held`;
const visibleRef = (column: "avatar_ref" | "cover_ref") =>
  `CASE WHEN p.${column} IS NOT NULL AND NOT ${isHeldProfileMedia("p.community_id", `p.${column}`)} THEN p.${column} END AS ${column}`;
const columns =
  `a.author_id,p.revision,${visibleText("display_name")},${visibleText("bio")},${visibleRef("avatar_ref")},${visibleRef("cover_ref")}`;

/** D1 owns authority and CAS. No metadata row is synthesized by a read. */
export class CommunityProfileStore {
  readonly db: D1Database;
  readonly context: AuthContext;
  constructor(db: D1Database, context: AuthContext) {
    this.db = db;
    this.context = context;
  }
  async assertContext() {
    bytes32(this.context.communityId);
    const identity = await this.db
      .prepare(
        "SELECT community_id,community_origin FROM application_identity WHERE id=1",
      )
      .first<{ community_id: string; community_origin: string }>();
    insist(
      identity?.community_id === this.context.communityId &&
        identity.community_origin === this.context.origin,
      "database_community_mismatch",
      503,
    );
  }
  async owner(session: AccountSession) {
    const row = await this.db
      .prepare(
        `SELECT ${columns},${ownerReturnHeld} FROM community_accounts a LEFT JOIN community_profiles p ON p.account_id=a.account_id AND p.community_id=? WHERE a.account_id=? AND a.author_id=?`,
      )
      .bind(this.context.communityId, session.account_id, session.author_id)
      .first<Row>();
    insist(row, "profile_account_unavailable", 503);
    return projection(this.context.communityId, row);
  }
  /** A blocked account's name, text and pictures are hidden, not deleted. */
  async public(author: string) {
    bytes32(author);
    const row = await this.db
      .prepare(
        `SELECT ${columns} FROM community_accounts a LEFT JOIN community_profiles p ON p.account_id=a.account_id AND p.community_id=? AND NOT ${isBlocked("a.account_id")} WHERE a.author_id=?`,
      )
      .bind(this.context.communityId, author)
      .first<Row>();
    insist(row, "profile_not_found", 404);
    return projection(this.context.communityId, row);
  }
  async receipt(
    session: AccountSession,
    id: string,
    requestHash?: string,
  ): Promise<ProfileMutationReceipt | null> {
    const row = await this.db
      .prepare(
        `SELECT m.request_hash,m.result_json,${isHeldProfileMedia("m.community_id", "json_extract(m.result_json,'$.avatarRef')")} AS avatar_held,${isHeldProfileMedia("m.community_id", "json_extract(m.result_json,'$.coverRef')")} AS cover_held,${isHeldProfileTextReceipt("m.community_id", "m.account_id", "json_extract(m.result_json,'$.revision')")} AS text_held FROM community_profile_mutations m WHERE m.community_id=? AND m.account_id=? AND m.mutation_id=?`,
      )
      .bind(this.context.communityId, session.account_id, id)
      .first<{
        request_hash: string;
        result_json: string | null;
        avatar_held: number;
        cover_held: number;
        text_held: number;
      }>();
    if (!row) return null;
    if (requestHash !== undefined)
      insist(
        row.request_hash === requestHash,
        "profile_mutation_conflict",
        409,
      );
    insist(row.result_json, "profile_mutation_unavailable", 503);
    const profile = JSON.parse(row.result_json) as PublicProfile;
    return {
      schema: "pirate.community-profile-mutation/1",
      mutationId: id,
      profile: {
        ...profile,
        ...(row.text_held ? { displayName: null, bio: null } : {}),
        ...(row.avatar_held ? { avatarRef: null } : {}),
        ...(row.cover_held ? { coverRef: null } : {}),
      },
    };
  }
  async write(
    session: AccountSession & { profileScope?: string },
    body: Omit<ProfileMutation, "uploads">,
    now: number,
    hash: string,
  ) {
    const community = this.context.communityId,
      account = session.account_id;
    const command = [
      community,
      account,
      body.mutationId,
      hash,
      body.expectedRevision,
    ];
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO community_profile_mutations(community_id,account_id,mutation_id,request_hash,expected_revision)
        SELECT ?,?,?,?,? WHERE COALESCE((SELECT revision FROM community_profiles WHERE community_id=? AND account_id=?),0)=?
        AND EXISTS(SELECT 1 FROM community_sessions s JOIN credential_bindings c ON c.binding_id=s.binding_id AND c.account_id=s.account_id
          JOIN community_accounts a ON a.account_id=s.account_id WHERE s.session_hash=? AND s.account_id=? AND s.binding_id=? AND s.community_id=? AND s.community_origin=? AND s.expires_at>? AND a.author_id=?)
        ON CONFLICT DO NOTHING`,
        )
        .bind(
          ...command,
          community,
          account,
          body.expectedRevision,
          session.session_hash,
          account,
          session.binding_id,
          community,
          session.profileScope ?? this.context.origin,
          now,
          session.author_id,
        ),
      this.db
        .prepare(
          `INSERT INTO community_profiles(community_id,account_id,revision,display_name,bio,avatar_ref,cover_ref)
        SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM community_profile_mutations WHERE community_id=? AND account_id=? AND mutation_id=? AND request_hash=? AND result_json IS NULL)
        ON CONFLICT(community_id,account_id) DO UPDATE SET revision=excluded.revision,display_name=excluded.display_name,bio=excluded.bio,avatar_ref=excluded.avatar_ref,cover_ref=excluded.cover_ref WHERE community_profiles.revision=?`,
        )
        .bind(
          community,
          account,
          body.expectedRevision + 1,
          body.displayName,
          body.bio,
          body.avatarRef,
          body.coverRef,
          community,
          account,
          body.mutationId,
          hash,
          body.expectedRevision,
        ),
      this.db
        .prepare(
          `UPDATE karaoke_state SET value=json_object('heldRevision',MAX(CASE WHEN json_valid(value) THEN COALESCE(CAST(json_extract(value,'$.heldRevision') AS INTEGER),0) ELSE 0 END,?),'active',0)
        WHERE key=${profileTextHoldKey("?", "?")}
          AND CASE WHEN json_valid(value) THEN COALESCE(json_extract(value,'$.active'),1)<>0 ELSE 1 END
          AND EXISTS(SELECT 1 FROM community_profiles p JOIN community_profile_mutations m ON m.community_id=p.community_id AND m.account_id=p.account_id WHERE p.community_id=? AND p.account_id=? AND p.revision=? AND m.mutation_id=? AND m.request_hash=? AND m.result_json IS NULL)`,
        )
        .bind(
          body.expectedRevision,
          community,
          account,
          community,
          account,
          body.expectedRevision + 1,
          body.mutationId,
          hash,
        ),
      this.db
        .prepare(
          `UPDATE community_profile_mutations SET result_json=(SELECT json_object('schema','pirate.community-profile/1','communityId',p.community_id,'authorId',a.author_id,'revision',p.revision,'displayName',p.display_name,'bio',p.bio,'avatarRef',p.avatar_ref,'coverRef',p.cover_ref) FROM community_profiles p JOIN community_accounts a ON a.account_id=p.account_id WHERE p.community_id=? AND p.account_id=? AND p.revision=?) WHERE community_id=? AND account_id=? AND mutation_id=? AND request_hash=? AND result_json IS NULL`,
        )
        .bind(
          community,
          account,
          body.expectedRevision + 1,
          community,
          account,
          body.mutationId,
          hash,
        ),
    ]);
    const saved = await this.receipt(session, body.mutationId, hash);
    if (!saved) {
      const live = await this.db
        .prepare(
          "SELECT 1 AS valid FROM community_sessions WHERE session_hash=? AND account_id=? AND expires_at>?",
        )
        .bind(session.session_hash, account, now)
        .first();
      insist(live, "session_required", 401);
      insist(false, "profile_revision_conflict", 409);
    }
    return saved;
  }
  /** The stored offset counts pages, not songs: the table ends at 100. */
  async page<T extends { postId: string; transactionHash: string }>(
    author: string,
    items: readonly T[],
    limit: number,
    cursor: string | null,
    profileRevision: number,
    now: number,
  ) {
    const community = this.context.communityId,
      snapshot = hashJson({
        community,
        author,
        profileRevision,
        publications: items.map((item) => [
          item.postId,
          item.transactionHash,
        ]),
      });
    let offset = 0;
    if (cursor !== null) {
      insist(/^[0-9a-f]{64}$/.test(cursor), "invalid_profile_cursor");
      const row = await this.db
        .prepare(
          "SELECT community_id,author_id,snapshot_hash,page_offset,page_size,expires_at FROM community_profile_activity_cursors WHERE token=?",
        )
        .bind(cursor)
        .first<{
          community_id: string;
          author_id: string;
          snapshot_hash: string;
          page_offset: number;
          page_size: number;
          expires_at: number;
        }>();
      insist(
        row &&
          row.community_id === community &&
          row.author_id === author &&
          row.page_size === limit,
        "invalid_profile_cursor",
      );
      insist(row.expires_at > now, "profile_cursor_expired", 410);
      insist(row.snapshot_hash === snapshot, "profile_activity_changed", 409);
      offset = row.page_offset * limit;
      insist(offset > 0 && offset < items.length, "invalid_profile_cursor");
    }
    let nextCursor: string | null = null;
    const next = offset / limit + 1;
    if (next * limit < items.length && next <= 100) {
      const expires = (Math.floor(now / 600_000) + 1) * 600_000;
      await this.db.batch([
        this.db
          .prepare(
            "DELETE FROM community_profile_activity_cursors WHERE expires_at<=?",
          )
          .bind(now),
        this.db
          .prepare(
            "INSERT INTO community_profile_activity_cursors(token,community_id,author_id,snapshot_hash,page_offset,page_size,expires_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
          )
          .bind(token(), community, author, snapshot, next, limit, expires),
      ]);
      const row = await this.db
        .prepare(
          "SELECT token FROM community_profile_activity_cursors WHERE community_id=? AND author_id=? AND snapshot_hash=? AND page_offset=? AND page_size=? AND expires_at=?",
        )
        .bind(community, author, snapshot, next, limit, expires)
        .first<{ token: string }>();
      insist(row, "profile_cursor_unavailable", 503);
      nextCursor = row.token;
    }
    return { items: items.slice(offset, offset + limit), nextCursor };
  }
}
