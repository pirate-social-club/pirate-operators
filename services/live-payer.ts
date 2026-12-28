// The payer of one Live. An ordinary wallet proves itself for one invitation or
// one payment link and gets a session for that link alone, beside whoever is
// signed in to the site in the same browser. It is no member: no account,
// profile or notification row is made for it.
//
// Its rows live in login_challenges, whose community_origin says what a row is
// for. A member sign-in looks only under the plain origin and a payer only under
// its own link, so neither can ever use the other's challenge or session.
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";
import type { AuthContext } from "../packages/community/accounts.ts";
import {
  CommunityError, hashText, insist, jsonBody, requestOrigin, text, token,
} from "../packages/community/common.ts";
import { signInText } from "../packages/community/ordinary-sign-in.ts";
import { equalTokens } from "../packages/community/token-comparison.ts";

export type PayerLink = { kind: "live-invite" | "live-payment"; handle: string };

const COOKIE = "__Host-live_payer";
const SESSION_S = 86400;
const CHALLENGE_MS = 300_000;

// Only the request admitted by the named dispatcher can use a bearer.
// Keep the canonical prefix for the existing recovery and revocation rules.
const named = /* @__PURE__ */ new WeakMap<Request, { page: string; scope: string; bearer?: string }>();
export function bindNamedPayer(request: Request, page: string, scope: string, bearer?: string) {
  named.set(request, { page, scope, bearer });
}
function linkUrl(origin: string, link: PayerLink) {
  return origin + "/#/" + link.kind + "/" + link.handle;
}
function linkScope(request: Request, context: AuthContext, link: PayerLink) {
  const grant = named.get(request);
  return linkUrl(context.origin, link) + (grant ? ":" + grant.scope : "");
}
const sessionScope = (request: Request, context: AuthContext, link: PayerLink) =>
  "payer-session:" + linkScope(request, context, link);
const payerCookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;

/** Only the confirmation serves the host too, so there the payer's page says whose it is.
 * Reserving and the review read the payer's session whatever the page says. */
export const asPayer = (request: Request) => named.has(request) || request.headers.get("x-live-payer") === "1";

export async function payerSession(
  request: Request, db: D1Database, context: AuthContext, link: PayerLink, now: number,
) {
  insist(new URL(request.url).origin === context.origin, "wrong_host", 403);
  const value = named.has(request) ? named.get(request)?.bearer : request.headers.get("cookie")?.split(";").map(part => part.trim())
    .find(part => part.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  insist(value && /^[a-f0-9]{64}$/.test(value), "session_required", 401);
  const id = hashText(value);
  const row = await db.prepare(
    "SELECT subject,message,expires_at FROM login_challenges WHERE challenge_id=? AND community_id=? AND community_origin=? AND consumed=0 AND expires_at>?",
  ).bind(id, context.communityId, sessionScope(request, context, link), now).first<{ subject: string; message: string; expires_at: number }>();
  insist(row, "session_required", 401);
  return { id, wallet: row.subject, csrf: row.message, expiresAtMs: row.expires_at };
}

export async function payerWrite(
  request: Request, db: D1Database, context: AuthContext, link: PayerLink, now: number,
) {
  requestOrigin(request, context.origin);
  const session = await payerSession(request, db, context, link, now);
  insist(named.has(request) || equalTokens(request.headers.get("x-csrf-token") ?? "", session.csrf), "csrf_required", 403);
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
  const grant = named.get(request);
  const answer = (body: object, value?: string, maxAge = SESSION_S) => {
    const response = reply(grant && value ? { ...body, token: value } : body);
    response.headers.set("cache-control", "private, no-store");
    if (!grant && value !== undefined) response.headers.set("set-cookie", payerCookie(value, maxAge));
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
      .bind(session.id, sessionScope(request, context, link)).run();
    return answer({ signedOut: true }, "", 0);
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
    ).bind(hashText(value), sessionScope(request, context, { kind: "live-payment", handle }), csrf,
      session.id, sessionScope(request, context, link), at).all();
    insist(opened.results.length === 1, "session_required", 401);
    return answer({ sponsorUrl: "/api/public/live-payment/" + handle },
      value, Math.floor((session.expiresAtMs - at) / 1000));
  }
  requestOrigin(request, context.origin);
  const body = await jsonBody(request);
  if (action === "challenge") {
    const { address } = body;
    insist(typeof address === "string" && isAddress(address, { strict: false }), "invalid_wallet");
    insist(await titleOf(link) !== null, "live_payment_not_found", 404);
    const at = now(), id = token();
    const message = signInText({
      address: getAddress(address),
      chainId: 100,
      domain: new URL(grant?.page ?? context.origin).host,
      uri: linkUrl(grant?.page ?? context.origin, link),
      version: "1",
      nonce: token(),
      issuedAt: new Date(at),
      expirationTime: new Date(at + CHALLENGE_MS),
      statement: "Pay for one live stream here. This does not make you a member or spend anything.",
    });
    await db.prepare(
      "INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at) VALUES(?,?,?,?,?,?)",
    ).bind(id, context.communityId, linkScope(request, context, link), address.toLowerCase(), message, at + CHALLENGE_MS).run();
    return answer({ id, message });
  }
  const id = text(body.id, 64), signature = text(body.signature, 1024);
  insist(/^[a-f0-9]{64}$/.test(id) && /^0x[0-9a-f]+$/i.test(signature), "invalid_login");
  const row = await db.prepare(
    "SELECT subject,message FROM login_challenges WHERE challenge_id=? AND community_id=? AND community_origin=? AND consumed=0 AND expires_at>?",
  ).bind(id, context.communityId, linkScope(request, context, link), now()).first<{ subject: Address; message: string }>();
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
    ).bind(hashText(value), sessionScope(request, context, link), csrf, at + SESSION_S * 1000, id, linkScope(request, context, link), at),
    db.prepare("UPDATE login_challenges SET consumed=1 WHERE challenge_id=? AND consumed=0 AND expires_at>? RETURNING 1").bind(id, at),
  ]);
  if (opened!.results.length !== 1 || used!.results.length !== 1)
    throw new CommunityError("expired_or_replayed_challenge", 401);
  return answer(await signedIn(row.subject, csrf), value);
}
