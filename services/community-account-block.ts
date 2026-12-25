import {
  accountSession,
  authenticatedWrite,
} from "../packages/community/accounts.ts";
import { blockKey, isBlocked } from "../packages/community/blocks.ts";
import { exact, insist, jsonBody } from "../packages/community/common.ts";
import type { CommunityProfilePorts } from "./community-profiles.ts";

/** The owner reads whether a member is blocked, blocks one or lets one back in.
 * The owner's own account and the prizes' accounts can never be blocked. */
export async function accountBlock(
  request: Request,
  { db, context, freshController, prizeWallets, now = Date.now }: CommunityProfilePorts,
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
  const kept = [controller, ...(prizeWallets?.() ?? [])].map((wallet) =>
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
  if (!write) return { blocked: !!member.blocked };
  const key = blockKey(member.account_id);
  await (blocked
    ? db
        .prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)")
        .bind(key, String(now()))
    : db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(key)
  ).run();
  return { blocked };
}
