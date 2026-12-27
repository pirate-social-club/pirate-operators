import type { AccountSession } from "../packages/community/accounts.ts";
import { hashJson } from "../packages/community/common.ts";

// Read the exact enrollment again inside the receipt batch. An inactive or
// mismatched row is a refusal, never an invitation to enroll a replacement.
export async function songMembership(db: D1Database, community: string, session: AccountSession, issuer: string) {
  const account = session.account_id;
  const credential = hashJson([session.binding_id, session.wallet, session.author_id]);
  const match = `m.active=1 AND m.issuer_hash=? AND m.credential_hash=?
    AND EXISTS (SELECT 1 FROM song_participants p WHERE p.community_id=m.community_id
      AND p.account_id=m.account_id AND p.subject_hash=m.subject_hash)
    AND EXISTS (SELECT 1 FROM song_commands c WHERE c.request_id=m.request_id AND c.attempt=m.attempt)`;
  const row = await db.prepare(`SELECT subject_hash, request_id, attempt, (${match}) AS valid
    FROM song_memberships m WHERE community_id=? AND account_id=?`)
    .bind(issuer, credential, community, account)
    .first<{ subject_hash: string; request_id: string; attempt: string; valid: number }>();
  const absent = {
    sql: "NOT EXISTS (SELECT 1 FROM song_memberships WHERE community_id=? AND account_id=?)",
    values: [community, account],
  };
  if (!row) return {
    guard: absent,
    // Only a fresh attempt can enroll. A concurrent winner can supply a
    // receipt only through the active membership that its own attempt created.
    receiptGuard: (subject: string, request: string) => ({
      sql: `((${absent.sql} AND NOT EXISTS (SELECT 1 FROM song_commands WHERE request_id=?))
        OR EXISTS (SELECT 1 FROM song_memberships m WHERE m.community_id=? AND m.account_id=?
          AND m.subject_hash=? AND m.request_id=? AND ${match}))`,
      values: [...absent.values, request, community, account, subject, request, issuer, credential],
    }),
    enroll: (subject: string, request: string, attempt: string) =>
      db.prepare(`INSERT INTO song_memberships
        SELECT ?,?,?,?,?,?,?,1 WHERE EXISTS (SELECT 1 FROM song_commands WHERE request_id=? AND attempt=?)`)
        .bind(community, account, subject, issuer, credential, request, attempt, request, attempt),
  };
  return {
    subject: row.subject_hash,
    valid: row.valid === 1,
    guard: {
      sql: `EXISTS (SELECT 1 FROM song_memberships m WHERE m.community_id=? AND m.account_id=?
        AND m.subject_hash=? AND m.request_id=? AND m.attempt=? AND ${match})`,
      values: [community, account, row.subject_hash, row.request_id, row.attempt, issuer, credential],
    },
  };
}
