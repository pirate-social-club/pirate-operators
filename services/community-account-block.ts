import { forgetChatAuthor } from "./community-live-chat.ts";
import {
  accountSession,
  authenticatedWrite,
} from "../packages/community/accounts.ts";
import { blockKey, isBlocked } from "../packages/community/blocks.ts";
import { areMemberVideosStopped, stopMemberVideos } from "../packages/community-media/member-videos.ts";
import { isHeldProfileText } from "../packages/community-profile/store.ts";
import { exact, insist, jsonBody } from "../packages/community/common.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import type { CommunityProfilePorts } from "./community-profiles.ts";

const PRIZE_WALLETS = "prizeWallets";
export const prizeWallets = (profile: RewardsProfile) =>
  [profile.operatorWallet, profile.payoutWallet, profile.ticketWallet, profile.drawingWallet ?? ""].filter(Boolean);
/** Kept for the time when Rewards is off, because the profile is gone then. */
export const rememberPrizeWallets = (db: D1Database, profile: RewardsProfile) =>
  db
    .prepare(
      `INSERT INTO karaoke_state(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`,
    )
    .bind(PRIZE_WALLETS, JSON.stringify(prizeWallets(profile)))
    .run();
export async function lastPrizeWallets(db: D1Database): Promise<string[]> {
  const value = await db
    .prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(PRIZE_WALLETS)
    .first<string>("value");
  return value ? JSON.parse(value) : [];
}

/** The owner lists currently blocked accounts so each profile can be reopened to unblock. */
export async function blockedAccounts(
  request: Request,
  { db, context, freshController }: CommunityProfilePorts,
) {
  insist(request.method === "GET", "method_not_allowed", 405);
  await accountSession(request, db, context);
  insist(freshController, "fresh_community_authority_required", 503);
  const controller = (await freshController()).toLowerCase();
  // Read again: the session may have ended during the authority read.
  const session = await accountSession(request, db, context);
  insist(session.wallet.toLowerCase() === controller, "profile_operator_required", 403);
  const prefix = blockKey(""), end = prefix.slice(0, -1) + ";";
  const rows = await db
    .prepare(
      `SELECT a.author_id AS authorId,
        CASE WHEN p.display_name IS NOT NULL AND NOT ${isHeldProfileText("p.community_id", "p.account_id")} THEN p.display_name END AS displayName
      FROM karaoke_state k JOIN community_accounts a ON a.account_id = substr(k.key, ?)
      LEFT JOIN community_profiles p ON p.account_id = a.account_id AND p.community_id = ?
      WHERE k.key >= ? AND k.key < ? ORDER BY CAST(k.value AS INTEGER) DESC, a.author_id ASC`,
    )
    .bind(prefix.length + 1, context.communityId, prefix, end)
    .all<{ authorId: string; displayName: string | null }>();
  return { accounts: rows.results.map(({ authorId, displayName }) => ({ authorId, displayName: displayName ?? null })) };
}

/** The owner reads whether a member is blocked, blocks one or lets one back in.
 * The owner's own account, the prizes' accounts and the host of the Lives can
 * never be blocked. */
export async function accountBlock(
  request: Request,
  { db, context, freshController, unblockable, now = Date.now }: CommunityProfilePorts,
  author: string,
) {
  const write = request.method === "POST";
  insist(write || request.method === "GET", "method_not_allowed", 405);
  const read = () =>
    write
      ? authenticatedWrite(request, db, context)
      : accountSession(request, db, context);
  await read();
  let blocked: unknown;
  if (write) {
    const body = await jsonBody(request, 1024);
    exact(body, ["blocked"]);
    blocked = body.blocked;
    insist(typeof blocked === "boolean", "invalid_account_block");
  }
  insist(freshController, "fresh_community_authority_required", 503);
  const controller = (await freshController()).toLowerCase();
  // Read again: the session may have ended during the authority read.
  const session = await read();
  insist(
    session.wallet.toLowerCase() === controller,
    "profile_operator_required",
    403,
  );
  const kept = [controller, ...((await unblockable?.()) ?? [])].map((wallet) =>
    wallet.toLowerCase(),
  );
  const member = await db
    .prepare(
      `SELECT a.account_id,${isBlocked("a.account_id")} AS blocked,
        EXISTS(SELECT 1 FROM credential_bindings b WHERE b.account_id=a.account_id
          AND lower(b.subject) IN (SELECT value FROM json_each(?))) AS kept
      FROM community_accounts a WHERE a.author_id=?`,
    )
    .bind(JSON.stringify(kept), author)
    .first<{ account_id: string; blocked: number; kept: number }>();
  insist(member, "profile_not_found", 404);
  // One that is blocked already can always be let back in.
  insist(
    !member.kept || blocked === false || (!write && member.blocked),
    "account_not_blockable",
    409,
  );
  if (!write) {
    if (!member.blocked) return { blocked: false };
    const p = await db
      .prepare("SELECT revision,avatar_ref,cover_ref FROM community_profiles WHERE community_id=? AND account_id=?")
      .bind(context.communityId, member.account_id)
      .first<{ revision: number; avatar_ref: string | null; cover_ref: string | null }>();
    return { blocked: true, revision: p?.revision ?? 0, avatarRef: p?.avatar_ref ?? null, coverRef: p?.cover_ref ?? null };
  }
  const key = blockKey(member.account_id);
  await (blocked
    ? db
        .prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)")
        .bind(key, String(now()))
    : db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(key)
  ).run();
  if (blocked) forgetChatAuthor(db, context.communityId, author);
  return { blocked };
}

/** The owner reads whether members may post videos, stops them all or lets them
 * post again. The owner's own videos are never stopped. */
export async function memberVideosSwitch(
  request: Request,
  { db, context, freshController, now = Date.now }: CommunityProfilePorts,
) {
  const write = request.method === "POST";
  insist(write || request.method === "GET", "method_not_allowed", 405);
  const read = () =>
    write
      ? authenticatedWrite(request, db, context)
      : accountSession(request, db, context);
  await read();
  let stopped: unknown;
  if (write) {
    const body = await jsonBody(request, 1024);
    exact(body, ["stopped"]);
    stopped = body.stopped;
    insist(typeof stopped === "boolean", "invalid_member_videos");
  }
  insist(freshController, "fresh_community_authority_required", 503);
  const controller = (await freshController()).toLowerCase();
  // Read again: the session may have ended during the authority read.
  const session = await read();
  insist(session.wallet.toLowerCase() === controller, "profile_operator_required", 403);
  if (typeof stopped === "boolean") await stopMemberVideos(db, stopped, now());
  return { stopped: stopped ?? (await areMemberVideosStopped(db)) };
}
