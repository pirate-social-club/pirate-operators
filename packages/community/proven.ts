// A member who has proven with the palm scan that a person holds the account.
// Accounts cost nothing, so strangers with many of them could take a whole day's
// places. The last quarter of a day is therefore only for proven members, once
// the community has one. Until then nobody could use it, so it stays open to all.
/** How much of a day's amount the others can use. */
export const forUnproven = (amount: number) => amount - Math.floor(amount / 4);
/** Whether the account in these SQL expressions is proven now. Only for a
 * database that has the tables of the proof. */
export const isProven = (community: string, account: string) =>
  `EXISTS(SELECT 1 FROM song_memberships proofs WHERE proofs.community_id=${community}
    AND proofs.account_id=${account} AND proofs.active=1)`;
/** Whether this site has those tables. Without them nobody can be proven. */
const canProve = async (db: D1Database) =>
  !!(await db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='song_memberships'").first());
/** Whether the community has a proven member now, for whom the quarter is kept. */
export const anyProven = async (db: D1Database, communityId: string) =>
  (await canProve(db)) &&
  !!(await db.prepare("SELECT 1 AS found FROM song_memberships WHERE community_id=? AND active=1 LIMIT 1")
    .bind(communityId).first());
/** Undefined on a site without the tables. */
export async function provenMember(db: D1Database, communityId: string, accountId: string) {
  if (!(await canProve(db))) return undefined;
  const row = await db.prepare(`SELECT ${isProven("?", "?")} AS proven`)
    .bind(communityId, accountId).first<{ proven: number }>();
  return row?.proven === 1;
}
