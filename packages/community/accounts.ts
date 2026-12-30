import type { D1Database } from "@cloudflare/workers-types";
import { captureNativeBusiness } from "./native-business-binding.ts";
import { ordinarySignInMessage } from "./ordinary-sign-in.ts";
import { getAddress, hashMessage, isAddress, type Address, type Hex } from "viem";
import {
  cookie,
  bytes32,
  hashText,
  insist,
  publicId,
  requestOrigin,
  token,
} from "./common.ts";
import { isBlocked } from "./blocks.ts";
import { equalTokens } from "./token-comparison.ts";
import {
  readSignInMessageV4,
  signInIssuedAtV4,
  signInMessageV4,
} from "../protocol/learning-results-v4.ts";

export interface AccountSession {
  session_hash: string;
  account_id: string;
  binding_id: string;
  author_id: Hex;
  wallet: Address;
  csrf_token: string;
  expires_at: number;
  blocked?: true;
}
export interface AuthContext {
  communityId: Hex;
  origin: string;
}
export async function ensureCommunityIdentity(
  db: D1Database,
  context: AuthContext,
) {
  bytes32(context.communityId);
  const url = new URL(context.origin);
  insist(
    url.protocol === "https:" && url.origin === context.origin,
    "invalid_community_origin",
  );
  await db
    .prepare(
      "INSERT INTO application_identity(id,community_id,community_origin) VALUES(1,?,?) ON CONFLICT DO NOTHING",
    )
    .bind(context.communityId, context.origin)
    .run();
  const saved = await db
    .prepare(
      "SELECT community_id,community_origin FROM application_identity WHERE id=1",
    )
    .first<{ community_id: string; community_origin: string }>();
  insist(
    saved?.community_id === context.communityId &&
      saved.community_origin === context.origin,
    "database_community_mismatch",
    503,
  );
}
/** The V4 results contract a sign-in authorizes, when the community uses it. */
export interface SignInV4 {
  chainId: number;
  contract: Address;
  communityId: Hex;
  publicationPolicy: Hex;
  policyVersion: number;
}
/** What a verifier checks: the exact personal-sign text, SIWE or V4. */
export type LoginProof = string;
export type VerifyLogin = (
  address: Address,
  proof: LoginProof,
  signature: Hex,
) => Promise<boolean>;

export interface SiweChallenge {
  id: string;
  message: string;
}
/** The V4 sign-in: a SIWE text that also carries publication permission. */
export interface SignInChallenge {
  id: string;
  kind: "sign-in-v4";
  message: string;
}
/** A V4 session ends no later than its sign-in can still be relayed. */
export const SIGN_IN_SESSION_S = 30 * 86400;
const NAMED_SESSION_MS = 12 * 60 * 60 * 1000;
/**
 * Without a V4 configuration the challenge is exactly the SIWE message. With
 * one, an account whose public results are off is also given only that
 * message: a V4 sign-in after a withdrawal exists only once the learner has
 * turned public results back on.
 */
export async function loginChallenge(
  db: D1Database,
  context: AuthContext,
  address: unknown,
  time?: number,
): Promise<SiweChallenge>;
export async function loginChallenge(
  db: D1Database,
  context: AuthContext,
  address: unknown,
  time: number,
  signInV4: SignInV4 | undefined,
): Promise<SiweChallenge | SignInChallenge>;
export async function loginChallenge(
  db: D1Database,
  context: AuthContext,
  address: unknown,
  time = Date.now(),
  signInV4?: SignInV4,
): Promise<SiweChallenge | SignInChallenge> {
  await ensureCommunityIdentity(db, context);
  const origin = context.origin;
  insist(typeof address === "string" && isAddress(address), "invalid_wallet");
  const subject = address.toLowerCase();
  const id = token();
  if (signInV4) {
    insist(
      signInV4.communityId === context.communityId &&
        isAddress(signInV4.contract) &&
        bytes32(signInV4.publicationPolicy) &&
        (signInV4.chainId === 6343 || signInV4.chainId === 31337) &&
        Number.isSafeInteger(signInV4.policyVersion) &&
        signInV4.policyVersion > 0,
      "sign_in_unavailable",
      503,
    );
    const settings = await db
      .prepare(
        `SELECT s.public_results_withdrawn_at AS withdrawn,s.last_withdrawn_at AS last FROM credential_bindings b
        JOIN learning_settings s ON s.account_id=b.account_id
        WHERE b.namespace='moss' AND b.network=6343 AND b.subject=?`,
      )
      .bind(subject)
      .first<{ withdrawn: number | null; last: number | null }>();
    if (settings?.withdrawn == null) {
      const message = signInMessageV4(
        {
          origin,
          chainId: signInV4.chainId,
          contract: signInV4.contract.toLowerCase() as Address,
          communityId: context.communityId,
          publicationPolicy: signInV4.publicationPolicy,
        },
        {
          learner: getAddress(address),
          nonce: publicId(),
          issuedAt: BigInt(signInIssuedAtV4(time, settings?.last)),
        },
      );
      await db
        .prepare(
          "INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at,kind,policy_version) VALUES(?,?,?,?,?,?,'sign-in-v4',?)",
        )
        .bind(
          id,
          context.communityId,
          origin,
          subject,
          message,
          time + 300_000,
          signInV4.policyVersion,
        )
        .run();
      return { id, kind: "sign-in-v4" as const, message };
    }
  }
  const message = ordinarySignInMessage(origin, address as Address, token(), time);
  await db
    .prepare(
      "INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at) VALUES(?,?,?,?,?,?)",
    )
    .bind(id, context.communityId, origin, subject, message, time + 300_000)
    .run();
  return { id, message };
}

/** The stored V4 challenge, checked against this community before any verifier sees it. */
function signInChallenge(context: AuthContext, subject: string, text: string) {
  const read = readSignInMessageV4(text);
  insist(
    read &&
      read.signIn.learner.toLowerCase() === subject &&
      read.context.communityId === context.communityId &&
      read.context.origin === context.origin,
    "invalid_login",
  );
  return { ...read, id: hashMessage(text) };
}

export async function loginVerify(
  db: D1Database,
  context: AuthContext,
  id: string,
  signature: string,
  verify: VerifyLogin,
  time = Date.now(),
) {
  const { sessionToken, ...result } = await completeLogin(db, context, id, signature, verify, time);
  return { cookie: cookie(sessionToken), ...result };
}

/** The named page has a separate row scope. Its token never becomes a cookie. */
export async function namedLoginVerify(
  db: D1Database, context: AuthContext, id: string, signature: string, verify: VerifyLogin,
  now: () => number,
) {
  insist(context.origin.startsWith("named-member:"), "wrong_login_scope", 403);
  const { sessionToken } = await completeLogin(db, context, id, signature, verify, now(), now);
  return { token: sessionToken, expiresInMs: NAMED_SESSION_MS };
}

async function completeLogin(
  db: D1Database, context: AuthContext, id: string, signature: string, verify: VerifyLogin,
  time: number, namedClock?: () => number,
) {
  insist(
    /^[a-f0-9]{64}$/.test(id) &&
      /^0x[0-9a-f]+$/i.test(signature) &&
      signature.length <= 32768,
    "invalid_login",
  );
  // Every column: a community without the V4 migration has no kind or
  // policy_version, and each of its challenges is SIWE.
  const row = await db
    .prepare(
      "SELECT * FROM login_challenges WHERE challenge_id=? AND community_id=? AND community_origin=?",
    )
    .bind(id, context.communityId, context.origin)
    .first<{
      subject: Address;
      message: string;
      expires_at: number;
      consumed: number;
      kind?: "siwe" | "sign-in-v4";
      policy_version?: number | null;
    }>();
  insist(
    row && !row.consumed && row.expires_at > time,
    "expired_or_replayed_challenge",
    401,
  );
  const c = { ...row, kind: row.kind ?? "siwe" };
  insist(c.kind === "siwe" || (!namedClock && c.kind === "sign-in-v4"), "invalid_login");
  // A SIWE challenge never carries an authorization; only a V4 sign-in does.
  const signIn =
    c.kind === "sign-in-v4"
      ? signInChallenge(context, c.subject, c.message)
      : undefined;
  insist(
    await verify(c.subject, c.message, signature as Hex),
    "invalid_login_signature",
    401,
  );
  time = Math.max(time, (namedClock ?? Date.now)());
  const accountId = crypto.randomUUID(),
    bindingId = crypto.randomUUID();
  const sessionToken = token(),
    sessionHash = hashText(sessionToken),
    // A named row is unreachable by cookies and has no CSRF secret. Reserve
    // its unused field for the immutable end of the ordinary login window.
    csrf = namedClock ? `until:${time + SIGN_IN_SESSION_S * 1000}:${c.subject}` : token();
  const open =
    "EXISTS(SELECT 1 FROM login_challenges WHERE challenge_id=? AND consumed=0 AND expires_at>?)";
  const statements = [
    db
      .prepare(
        `INSERT INTO community_accounts(account_id,author_id,created_at)
      SELECT ?,?,? WHERE ${open} AND NOT EXISTS(
        SELECT 1 FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?)`,
      )
      .bind(accountId, publicId(), time, id, time, c.subject),
    db
      .prepare(
        `INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at)
      SELECT ?,account_id,'moss',6343,?,? FROM community_accounts WHERE account_id=? AND ${open}
      ON CONFLICT(namespace,network,subject) DO NOTHING`,
      )
      .bind(bindingId, c.subject, time, accountId, id, time),
    db
      .prepare(
        `INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at)
      SELECT ?,?,?,account_id,binding_id,?,? FROM credential_bindings
      WHERE namespace='moss' AND network=6343 AND subject=? AND ${open}`,
      )
      .bind(
        sessionHash,
        context.communityId,
        context.origin,
        csrf,
        signIn
          ? Math.min(
              time + SIGN_IN_SESSION_S * 1000,
              (Number(signIn.signIn.issuedAt) + SIGN_IN_SESSION_S) * 1000,
            )
          : time + (namedClock ? NAMED_SESSION_MS : SIGN_IN_SESSION_S * 1000),
        c.subject,
        id,
        time,
      ),
  ];
  // The account's sign-ins that count: issued after its last withdrawal
  // (issued_at is seconds, withdrawal times milliseconds).
  const counted = (alias: string) =>
    `${alias}.issued_at*1000>COALESCE((SELECT s.last_withdrawn_at FROM learning_settings s WHERE s.account_id=b.account_id),-1)`;
  const issuedAt = signIn ? Number(signIn.signIn.issuedAt) : 0;
  if (signIn)
    // Pending sign-in, in the same batch as the session; it is relayed only
    // when the learner first practises. A withdrawn account stores nothing,
    // nor does one with a sign-in recorded on chain since its last
    // withdrawal, nor one whose pending relay was already requested. A
    // sign-in issued at or before the last withdrawal is never stored, and
    // an older challenge completed late never displaces a newer pending one.
    statements.push(
      db
        .prepare(
          `INSERT INTO learning_authorizations(authorization_id,account_id,subject,sign_in_json,message,signature,policy_hash,policy_version,issued_at,state,tx_hash,created_at,updated_at)
      SELECT ?1,b.account_id,b.subject,?2,?10,?3,?4,?5,?6,'pending',NULL,?7,?7 FROM credential_bindings b
      WHERE b.namespace='moss' AND b.network=6343 AND b.subject=?8
      AND EXISTS(SELECT 1 FROM login_challenges WHERE challenge_id=?9 AND consumed=0 AND expires_at>?7 AND kind='sign-in-v4')
      AND ?6*1000>COALESCE((SELECT s.last_withdrawn_at FROM learning_settings s WHERE s.account_id=b.account_id),-1)
      AND NOT EXISTS(SELECT 1 FROM learning_settings s WHERE s.account_id=b.account_id AND s.public_results_withdrawn_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM learning_authorizations r WHERE r.account_id=b.account_id AND r.state='recorded' AND ${counted("r")})
      AND NOT EXISTS(SELECT 1 FROM learning_authorizations r WHERE r.account_id=b.account_id AND r.state='pending'
        AND (r.relay_requested_at IS NOT NULL OR r.issued_at>?6) AND ${counted("r")}) RETURNING 1`,
        )
        .bind(
          signIn.id,
          // The compact authorize arguments the operator relays.
          JSON.stringify({
            learner: signIn.signIn.learner,
            nonce: signIn.signIn.nonce,
            issuedAt: String(signIn.signIn.issuedAt),
          }),
          signature.toLowerCase(),
          signIn.context.publicationPolicy,
          c.policy_version ?? null,
          issuedAt,
          time,
          c.subject,
          id,
          c.message,
        ),
      // At most one pending sign-in per account: the new one replaces any
      // older one whose relay was never requested. It runs only when the new
      // row was stored, so a refused older sign-in removes nothing.
      db
        .prepare(
          `DELETE FROM learning_authorizations WHERE state='pending' AND relay_requested_at IS NULL
      AND authorization_id<>?1 AND issued_at<=?2
      AND account_id=(SELECT account_id FROM learning_authorizations WHERE authorization_id=?1 AND state='pending')`,
        )
        .bind(signIn.id, issuedAt),
    );
  statements.push(...await captureNativeBusiness(db,"session",sessionHash,"",id,false,signature));
  statements.push(
    db
      .prepare(
        "UPDATE login_challenges SET consumed=1 WHERE challenge_id=? AND consumed=0 AND expires_at>?",
      )
      .bind(id, time),
  );
  const result = await db.batch(statements);
  insist(
    result[2]!.meta.changes === 1 && result.at(-1)!.meta.changes === 1,
    "expired_or_replayed_challenge",
    401,
  );
  return {
    sessionToken,
    csrf,
    // The row itself: meta.changes also counts what the learning triggers write.
    ...(signIn && result[3]!.results.length === 1
      ? { authorizationId: signIn.id }
      : {}),
  };
}

/** Only what a blocked account needs to claim a prize it has won, and to sign out. */
export interface BlockedAccess {
  evenBlocked?: boolean;
}
// Only the exact, internally dispatched request carries this authority.
// Clones and outgoing requests cannot inherit it through headers.
const actions = /* @__PURE__ */ new WeakMap<Request, {
  context: AuthContext; session: AccountSession; named?: AuthContext;
}>();
export const isMemberAction = (request: Request) => actions.has(request);
export function bindMemberAction(request: Request, context: AuthContext, session: AccountSession, named?: AuthContext) {
  actions.set(request, { context, session, named });
}
export const sessionOrigin = (request: Request, context: AuthContext) => actions.get(request)?.named?.origin ?? context.origin;

// Only the service can transfer verified authority to its normalized lesson
// request. A browser header or an ordinary Request.clone() cannot carry it.
export function lessonRequest(source: Request, normalized: Request) {
  const action = actions.get(source);
  if (action) {
    insist(normalized.url.split("?")[0] === action.context.origin + "/api/study/lessons" &&
      source.url === normalized.url.split("?")[0] && source.method === "POST", "wrong_origin", 403);
    actions.set(normalized, action);
  }
  return normalized;
}

export async function accountSession(
  request: Request,
  db: D1Database,
  context: AuthContext,
  time = Date.now(),
  { evenBlocked = false }: BlockedAccess = {},
): Promise<AccountSession> {
  insist(new URL(request.url).origin === context.origin, "wrong_host", 403);
  const action = actions.get(request);
  if (action) {
    insist(context.communityId === action.context.communityId && context.origin === action.context.origin &&
      action.session.expires_at > time, "session_required", 401);
    insist(evenBlocked || !action.session.blocked, "account_blocked", 403);
    const pathname = new URL(request.url).pathname;
    if (action.named && action.named.origin !== context.origin &&
        (pathname.startsWith("/api/karaoke/") || pathname.startsWith("/api/operator/") ||
          pathname.startsWith("/api/profile/operator/") || pathname.startsWith("/api/live/") ||
          pathname.startsWith("/api/media/"))) {
      const current = await readSessionHash(db, action.named, action.session.session_hash, time, evenBlocked);
      insist(current.csrf_token === action.session.csrf_token && current.binding_id === action.session.binding_id &&
        current.account_id === action.session.account_id && current.wallet === action.session.wallet, "session_required", 401);
      return current;
    }
    return action.session;
  }
  const value = request.headers
    .get("cookie")
    ?.split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith("__Host-community_session="))
    ?.slice(25);
  insist(value && /^[a-f0-9]{64}$/.test(value), "session_required", 401);
  return readSession(db, context, value, time, evenBlocked);
}

export async function namedAccountSession(
  request: Request, db: D1Database, context: AuthContext, time: number,
  purpose: "session" | "logout" | "action", { evenBlocked = false }: BlockedAccess = {},
) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "");
  insist(token && context.origin.startsWith("named-member:"), "session_required", 401);
  const session = await readSession(db, context, token[1], time, purpose !== "action" || evenBlocked);
  if (purpose === "logout") return session;
  const end = namedSignInEnd(session);
  insist(end > time, "session_required", 401);
  if (purpose !== "session") return session;
  return renewNamedLease(db, context, session, time, end, NAMED_SESSION_MS);
}

export function namedSignInEnd(session: AccountSession) {
  const bound = /^until:([0-9]+):(0x[0-9a-f]{40})$/.exec(session.csrf_token);
  const end = Number(bound?.[1]);
  insist(bound?.[2] === session.wallet && Number.isSafeInteger(end), "session_required", 401);
  return end;
}

/** Only after Live has verified host authority. A duplicate Go Live that
 * finds the existing broadcast never needs to start a second lease. */
export async function hostSessionUntil(request: Request, db: D1Database, session: AccountSession, time: number, minimum: number) {
  const named = actions.get(request)?.named;
  if (!named) return session.expires_at;
  const end = namedSignInEnd(session);
  insist(end - time >= minimum, "live_session_expiring", 401);
  return (await renewNamedLease(db, named, session, time, end, minimum)).expires_at;
}

async function renewNamedLease(db: D1Database, context: AuthContext, session: AccountSession, time: number, end: number, duration: number) {
  // Never recreate a row, renew after expiry or shorten a concurrent renewal.
  // The account, binding and restriction must still match the session we return.
  const renewed = await db.prepare(
    `UPDATE community_sessions SET expires_at=MIN(?, MAX(expires_at, ?))
     WHERE session_hash=? AND community_id=? AND community_origin=? AND expires_at>?
       AND account_id=? AND binding_id=? AND csrf_token=?
       AND EXISTS (SELECT 1 FROM credential_bindings WHERE account_id=? AND binding_id=?
         AND namespace='moss' AND network=6343 AND subject=?)
       AND ${isBlocked("community_sessions.account_id")}=?
     RETURNING expires_at`,
  ).bind(end, time + duration, session.session_hash, context.communityId, context.origin, time,
    session.account_id, session.binding_id, session.csrf_token, session.account_id,
    session.binding_id, session.wallet, session.blocked ? 1 : 0).first<{ expires_at: number }>();
  insist(renewed, "session_required", 401);
  return { ...session, expires_at: renewed.expires_at };
}

async function readSession(
  db: D1Database, context: AuthContext, value: string, time: number, evenBlocked: boolean,
): Promise<AccountSession> {
  return readSessionHash(db, context, hashText(value), time, evenBlocked);
}

async function readSessionHash(
  db: D1Database, context: AuthContext, sessionHash: string, time: number, evenBlocked: boolean,
): Promise<AccountSession> {
  const s = await db
    .prepare(
      `SELECT s.session_hash,s.account_id,s.binding_id,s.csrf_token,s.expires_at,
      a.author_id,c.subject AS wallet,${isBlocked("s.account_id")} AS blocked
      FROM community_sessions s
      JOIN community_accounts a ON a.account_id=s.account_id
      JOIN credential_bindings c ON c.binding_id=s.binding_id AND c.account_id=s.account_id
      WHERE s.session_hash=? AND s.expires_at>? AND s.community_id=? AND s.community_origin=?`,
    )
    .bind(sessionHash, time, context.communityId, context.origin)
    .first<Omit<AccountSession, "blocked"> & { blocked: number }>();
  insist(s, "session_required", 401);
  const { blocked, ...session } = s;
  insist(evenBlocked || !blocked, "account_blocked", 403);
  return blocked ? { ...session, blocked: true } : session;
}
export async function authenticatedWrite(
  request: Request,
  db: D1Database,
  context: AuthContext,
  access?: BlockedAccess,
) {
  requestOrigin(request, context.origin);
  const s = await accountSession(request, db, context, undefined, access);
  insist(
    isMemberAction(request) || equalTokens(request.headers.get("x-csrf-token") ?? "", s.csrf_token),
    "csrf_required",
    403,
  );
  return s;
}

/** Return all EVM wallets currently bound to `accountId` in `credential_bindings` (server-proven only). */
export async function listAccountWallets(
  db: D1Database,
  accountId: string,
): Promise<Address[]> {
  const rows = (
    await db
      .prepare(
        "SELECT subject FROM credential_bindings WHERE account_id=? AND namespace='moss' AND network=6343 ORDER BY created_at ASC, binding_id ASC",
      )
      .bind(accountId)
      .all<{ subject: string }>()
  ).results;
  const out: Address[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (typeof row.subject === "string" && isAddress(row.subject)) {
      const addr = getAddress(row.subject);
      const lower = addr.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        out.push(addr);
      }
    }
  }
  return out;
}

/** Check whether `wallet` is currently bound to `accountId` in `credential_bindings`. */
export async function isAccountWalletLinked(
  db: D1Database,
  accountId: string,
  wallet: Address,
): Promise<boolean> {
  if (!isAddress(wallet)) return false;
  const row = await db
    .prepare(
      "SELECT 1 AS linked FROM credential_bindings WHERE account_id=? AND namespace='moss' AND network=6343 AND lower(subject)=lower(?) LIMIT 1",
    )
    .bind(accountId, wallet)
    .first<{ linked: number }>();
  return row?.linked === 1;
}
