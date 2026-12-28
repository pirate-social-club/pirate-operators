import type { AccountSession } from "../packages/community/accounts.ts";
import { hashText, insist, token } from "../packages/community/common.ts";
import { isBlocked } from "../packages/community/blocks.ts";

interface Context { origin: string; communityId: string; service: string }

// Keep the operator proof inside the service. One pending opening per
// ticket and tab, replaced by a readback, usable for at most 30 seconds.
export async function namedTake(answer: Response, db: D1Database, context: Context,
  session: AccountSession, now: () => number) {
  const body = await answer.json() as { state?: string; proof?: string; socketUrl?: string;
    ticket?: { body: { ticketId: string; expiresAt: number } } };
  if (body.state !== undefined && body.state !== "open") return Response.json(body, answer);
  const ticket = body.ticket?.body;
  insist(ticket && /^0x[a-f0-9]{64}$/.test(ticket.ticketId) && Number.isSafeInteger(ticket.expiresAt) &&
    body.proof && /^0x[a-f0-9]{130}$/.test(body.proof), "invalid_karaoke_ticket", 502);
  const proof = token(), at = now(), until = Math.min(at + 30000, ticket.expiresAt * 1000, session.expires_at);
  insist(until > at, "expired_ticket", 400);
  const value = JSON.stringify({ proof: body.proof, session: session.session_hash, scope: context.origin,
    account: session.account_id, binding: session.binding_id, wallet: session.wallet, until, digest: hashText(proof) });
  await db.batch([
    db.prepare("DELETE FROM karaoke_state WHERE key GLOB 'namedSocket:*' AND json_extract(value,'$.until')<=?").bind(at),
    db.prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
      .bind("namedSocket:" + ticket.ticketId + ":" + session.session_hash, value),
  ]);
  body.proof = proof;
  body.socketUrl = context.service.replace("https:", "wss:") + "/attempt";
  return Response.json(body, answer);
}

export async function consumeOpening(db: D1Database, context: Context, ticketId: string, proof: string, at: number) {
  // Consume only after checking the original grant, owner, session, binding
  // and block status together. Two competing upgrades cannot both win.
  // D1 refuses a GLOB this long, so read the ticket's keys, up to ':', as a range.
  const opening = "namedSocket:" + ticketId;
  const row = await db.prepare(`DELETE FROM karaoke_state AS k WHERE key>=? AND key<?
    AND json_extract(value,'$.digest')=? AND json_extract(value,'$.scope')=? AND json_extract(value,'$.until')>?
    AND EXISTS (SELECT 1 FROM community_sessions s
      JOIN credential_bindings b ON b.account_id=s.account_id AND b.binding_id=s.binding_id
      JOIN karaoke_state owner ON owner.key=? AND json_extract(owner.value,'$.accountId')=s.account_id
      WHERE json_extract(owner.value,'$.bindingId')=s.binding_id AND json_extract(owner.value,'$.wallet')=b.subject
        AND s.session_hash=json_extract(k.value,'$.session') AND s.community_origin=? AND s.community_id=? AND s.expires_at>?
        AND s.account_id=json_extract(k.value,'$.account') AND s.binding_id=json_extract(k.value,'$.binding')
        AND b.subject=json_extract(k.value,'$.wallet') AND b.namespace='moss' AND b.network=6343
        AND NOT ${isBlocked("s.account_id")})
    RETURNING value`).bind(opening + ":", opening + ";", hashText(proof), context.origin, at,
      "karaokeTicketOwner:" + ticketId, context.origin, context.communityId, at).first<{ value: string }>();
  insist(row, "expired_ticket", 400);
  return JSON.parse(row.value).proof as string;
}
