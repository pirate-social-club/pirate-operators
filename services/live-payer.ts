// The payer of one Live. An ordinary wallet proves itself for one invitation or
// one payment link and gets a session for that link alone, beside whoever is
// signed in to the site in the same browser. It is no member: no account,
// profile or notification row is made for it.
//
// Its rows live in login_challenges, whose community_origin says what a row is
// for. A member sign-in looks only under the plain origin and a payer only under
// its own link, so neither can ever use the other's challenge or session.
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";
import { createSiweMessage } from "viem/siwe";
import type { AuthContext } from "../packages/community/accounts.ts";
import {
  CommunityError, hashText, insist, jsonBody, requestOrigin, text, token,
} from "../packages/community/common.ts";
import { equalTokens } from "../packages/community/token-comparison.ts";

export type PayerLink = { kind: "live-invite" | "live-payment"; handle: string };

const COOKIE = "__Host-live_payer";
const SESSION_S = 86400;
const CHALLENGE_MS = 300_000;

const linkUrl = (context: AuthContext, link: PayerLink) => `${context.origin}/#/${link.kind}/${link.handle}`;
const sessionScope = (context: AuthContext, link: PayerLink) => "payer-session:" + linkUrl(context, link);
const payerCookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;

/** Only the confirmation serves the host too, so there the payer's page says whose it is.
 * Reserving and the review read the payer's session whatever the page says. */
export const asPayer = (request: Request) => request.headers.get("x-live-payer") === "1";

export async function payerSession(
  request: Request, db: D1Database, context: AuthContext, link: PayerLink, now: number,
) {
  insist(new URL(request.url).origin === context.origin, "wrong_host", 403);
  const value = request.headers.get("cookie")?.split(";").map(part => part.trim())
    .find(part => part.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  insist(value && /^[a-f0-9]{64}$/.test(value), "session_required", 401);
  const id = hashText(value);
  const row = await db.prepare(
    "SELECT subject,message,expires_at FROM login_challenges WHERE challenge_id=? AND community_id=? AND community_origin=? AND consumed=0 AND expires_at>?",
  ).bind(id, context.communityId, sessionScope(context, link), now).first<{ subject: string; message: string; expires_at: number }>();
  insist(row, "session_required", 401);
  return { id, wallet: row.subject, csrf: row.message, expiresAtMs: row.expires_at };
}

export async function payerWrite(
  request: Request, db: D1Database, context: AuthContext, link: PayerLink, now: number,
) {
  requestOrigin(request, context.origin);
  const session = await payerSession(request, db, context, link, now);
  insist(equalTokens(request.headers.get("x-csrf-token") ?? "", session.csrf), "csrf_required", 403);
  return session;
}

/** Sign-in, the session read and sign-out of a payer, all under its own link. The
 * wallet that reserved with an invitation can go on from it to its own payment. */
export async function livePayerApi(
  request: Request, db: D1Database, context: AuthContext,
  reply: (body: unknown, status?: number) => Response,
  now: () => number,
  /** The title of the stream behind a link, or null where there is none. */
  titleOf: (link: PayerLink) => Promise<string | null>,
  /** The payment of the order this wallet reserved with an invitation, or null. */
  paymentOf: (invitation: string, wallet: string) => Promise<string | null>,
) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/live/payer/")) return null;
  const path = /^\/api\/live\/payer\/(live-invite|live-payment)\/([a-f0-9]{64})(?:\/(challenge|verify|sign-out|continue))?$/.exec(url.pathname);
  insist(path && !url.search, "not_found", 404);
  const link = { kind: path[1], handle: path[2] } as PayerLink, action = path[3];
  insist(request.method === (action ? "POST" : "GET"), "method_not_allowed", 405);
  const answer = (body: unknown, setCookie?: string) => {
    const response = reply(body);
    response.headers.set("cache-control", "private, no-store");
    if (setCookie) response.headers.set("set-cookie", setCookie);
    return response;
  };
  // The title is all that a payer learns of the host's stream. It never holds up a session.
  const signedIn = async (payer: string, csrf: string) => {
    const title = await titleOf(link).catch(() => null);
    return { payer, csrf, ...(title === null ? {} : { title }) };
  };
  if (!action) {
    const session = await payerSession(request, db, context, link, now());
    return answer(await signedIn(session.wallet, session.csrf));
  }
  if (action === "sign-out") {
    const session = await payerWrite(request, db, context, link, now());
    await db.prepare("DELETE FROM login_challenges WHERE challenge_id=? AND community_origin=?")
      .bind(session.id, sessionScope(context, link)).run();
    return answer({ signedOut: true }, payerCookie("", 0));
  }
  if (action === "continue") {
    insist(link.kind === "live-invite", "not_found", 404);
    const session = await payerWrite(request, db, context, link, now());
    const handle = await paymentOf(link.handle, session.wallet);
    insist(handle, "live_payment_not_found", 404);
    // The same wallet already signed for this order, so it does not sign again.
    // Its new session opens that one payment and lasts no longer than this one.
    const value = token(), csrf = token(), at = now();
    const opened = await db.prepare(
      `INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at)
       SELECT ?,community_id,?,subject,?,expires_at FROM login_challenges
       WHERE challenge_id=? AND community_origin=? AND consumed=0 AND expires_at>? RETURNING 1`,
    ).bind(hashText(value), sessionScope(context, { kind: "live-payment", handle }), csrf,
      session.id, sessionScope(context, link), at).all();
    insist(opened.results.length === 1, "session_required", 401);
    return answer({ sponsorUrl: "/api/public/live-payment/" + handle },
      payerCookie(value, Math.floor((session.expiresAtMs - at) / 1000)));
  }
  requestOrigin(request, context.origin);
  const body = await jsonBody(request);
  if (action === "challenge") {
    const { address } = body;
    insist(typeof address === "string" && isAddress(address, { strict: false }), "invalid_wallet");
    insist(await titleOf(link) !== null, "live_payment_not_found", 404);
    const at = now(), id = token();
    const message = createSiweMessage({
      address: getAddress(address),
      chainId: 100,
      domain: new URL(context.origin).host,
      uri: linkUrl(context, link),
      version: "1",
      nonce: token(),
      issuedAt: new Date(at),
      expirationTime: new Date(at + CHALLENGE_MS),
      statement: "Pay for one live stream here. This does not make you a member or spend anything.",
    });
    await db.prepare(
      "INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at) VALUES(?,?,?,?,?,?)",
    ).bind(id, context.communityId, linkUrl(context, link), address.toLowerCase(), message, at + CHALLENGE_MS).run();
    return answer({ id, message });
  }
  const id = text(body.id, 64), signature = text(body.signature, 1024);
  insist(/^[a-f0-9]{64}$/.test(id) && /^0x[0-9a-f]+$/i.test(signature), "invalid_login");
  const row = await db.prepare(
    "SELECT subject,message FROM login_challenges WHERE challenge_id=? AND community_id=? AND community_origin=? AND consumed=0 AND expires_at>?",
  ).bind(id, context.communityId, linkUrl(context, link), now()).first<{ subject: Address; message: string }>();
  insist(row, "expired_or_replayed_challenge", 401);
  // Only the key of an ordinary wallet can pay on Gnosis, so no contract is asked.
  insist(await verifyMessage({ address: row.subject, message: row.message, signature: signature as Hex }).catch(() => false),
    "invalid_login_signature", 401);
  const value = token(), csrf = token(), at = now();
  // The rows themselves: meta.changes also counts what the learning triggers write.
  const [opened, used] = await db.batch([
    db.prepare(
      `INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at)
       SELECT ?,community_id,?,subject,?,? FROM login_challenges
       WHERE challenge_id=? AND community_origin=? AND consumed=0 AND expires_at>? RETURNING 1`,
    ).bind(hashText(value), sessionScope(context, link), csrf, at + SESSION_S * 1000, id, linkUrl(context, link), at),
    db.prepare("UPDATE login_challenges SET consumed=1 WHERE challenge_id=? AND consumed=0 AND expires_at>? RETURNING 1").bind(id, at),
  ]);
  if (opened!.results.length !== 1 || used!.results.length !== 1)
    throw new CommunityError("expired_or_replayed_challenge", 401);
  return answer(await signedIn(row.subject, csrf), payerCookie(value, SESSION_S));
}
