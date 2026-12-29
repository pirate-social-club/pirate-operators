import { bindNamedPayer } from "./live-payer.ts";
import { captureExpired, type HostCapture } from "./community-live-health.ts";
import { consumeOpening, namedTake } from "./named-karaoke.ts";
import { actionPrefix, memberAction } from "../packages/community/member-actions.ts";
import { getAddress, isAddress } from "viem";
import {
  bindMemberAction, ensureCommunityIdentity, namedSignInEnd, namedAccountSession, namedLoginVerify, type VerifyLogin,
} from "../packages/community/accounts.ts";
import { emptyBody, exact, hashJson, insist, jsonBody, text, token } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { ordinarySignInMessage } from "../packages/community/ordinary-sign-in.ts";

export function memberAccess(config: CommunityConfig) {
  if (config.schema !== "pirate.community-config/4" || config.chainId !== 6343 ||
      config.configurationRevision !== 2 || !config.app.memberOrigins?.length) return;
  return { origins: config.app.memberOrigins, generation: config.configurationRevision };
}

function namedAuthority(request: Request, planId: string, settled: () => Promise<CommunityConfig>) {
  const page = request.headers.get("origin");
  insist(page && !request.headers.has("cookie"), "wrong_origin", 403);
  const scope = (config: CommunityConfig) => {
    insist(memberAccess(config)?.origins.includes(page), "wrong_origin", 403);
    // A non-URL scope cannot match the canonical cookie or any payer link.
    return "named-member:" + hashJson([planId, config, page]);
  };
  const authority = async () => {
    const config = await settled();
    return { communityId: config.communityId, origin: scope(config), config, service: config.app.origin,
      generation: config.configurationRevision };
  };
  return { page, authority, scope };
}

export async function namedSocket(request: Request, db: D1Database, planId: string,
  settled: () => Promise<CommunityConfig>, now: () => number) {
  const url = new URL(request.url);
  const match = /^\?ticketId=(0x[a-f0-9]{64})&proof=([a-f0-9]{64})$/.exec(url.search);
  insist(match && !request.headers.has("authorization"), "invalid_karaoke_socket_request", 400);
  const context = await namedAuthority(request, planId, settled).authority();
  const proof = await consumeOpening(db, context, match[1], match[2], now());
  return new Request("http://operator/attempt?ticketId=" + match[1] + "&proof=" + proof,
    { headers: { upgrade: "websocket" } });
}

function runningLiveTarget(method: string, name: string): { broadcastId?: string } | undefined {
  if (method === "GET" && name === "live/active") return {};
  const match = /^live\/broadcast\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(\/[^/]+|\/file\/[^/]+)?$/.exec(name);
  if (!match) return undefined;
  const suffix = match[2];
  if (!suffix && method === "GET") return { broadcastId: match[1] };
  if (method === "POST" && (suffix === "/resume" || suffix === "/heartbeat" || suffix === "/end"))
    return { broadcastId: match[1] };
  if (method === "PUT" && suffix?.startsWith("/file/")) return { broadcastId: match[1] };
  return undefined;
}

async function hasRunningLive(
  db: D1Database, communityId: string, target: { broadcastId?: string }, now: number, accountId?: string,
): Promise<boolean> {
  try {
    const query = target.broadcastId
      ? accountId
        ? db.prepare(
            `SELECT admission_state, broadcast_json FROM live_broadcasts
             WHERE community_id=? AND broadcast_id=? AND account_id=? AND admission_state IN ('preparing','live')
             LIMIT 1`,
          ).bind(communityId, target.broadcastId, accountId)
        : db.prepare(
            `SELECT admission_state, broadcast_json FROM live_broadcasts
             WHERE community_id=? AND broadcast_id=? AND admission_state IN ('preparing','live')
             LIMIT 1`,
          ).bind(communityId, target.broadcastId)
      : accountId
        ? db.prepare(
            `SELECT admission_state, broadcast_json FROM live_broadcasts
             WHERE community_id=? AND account_id=? AND admission_state IN ('preparing','live')`,
          ).bind(communityId, accountId)
        : db.prepare(
            `SELECT admission_state, broadcast_json FROM live_broadcasts
             WHERE community_id=? AND admission_state IN ('preparing','live')`,
          ).bind(communityId);
    const { results } = await query.all<{ admission_state: string; broadcast_json: string }>();
    return results.some(row => {
      const parsed = JSON.parse(row.broadcast_json) as { hostCapture?: HostCapture };
      return !!parsed.hostCapture && !captureExpired(parsed.hostCapture, now);
    });
  } catch (error) {
    if (error instanceof Error && /no such table:\s*live_broadcasts/i.test(error.message)) return false;
    throw error;
  }
}

async function readOwnedBroadcast(db: D1Database, communityId: string, broadcastId: string, accountId: string) {
  try {
    return await db.prepare(
      `SELECT admission_state, broadcast_json FROM live_broadcasts
       WHERE community_id=? AND broadcast_id=? AND account_id=?
       LIMIT 1`,
    ).bind(communityId, broadcastId, accountId).first<{ admission_state: string; broadcast_json: string }>();
  } catch (error) {
    if (error instanceof Error && /no such table:\s*live_broadcasts/i.test(error.message)) return null;
    throw error;
  }
}

function broadcastIsRunning(row: { admission_state: string; broadcast_json: string } | null, now: number) {
  if (!row || (row.admission_state !== "live" && row.admission_state !== "preparing")) return false;
  const parsed = JSON.parse(row.broadcast_json) as { hostCapture?: HostCapture };
  return !!parsed.hostCapture && !captureExpired(parsed.hostCapture, now);
}

export async function namedAction(
  request: Request, db: D1Database, planId: string, security: Headers,
  settled: () => Promise<CommunityConfig>, now: () => number,
  dispatch: (request: Request, options?: { noRunningLiveCache?: boolean }) => Promise<Response>,
  readBoard?: (postId: string, origin: string, recheck: () => Promise<void>) => Promise<Response>,
  runningLive?: { peek: () => CommunityConfig | undefined; read: () => Promise<CommunityConfig> },
) {
  const url = new URL(request.url), path = url.pathname + url.search;
  const liveOwner = request.method === "GET" && !url.search && path.startsWith(actionPrefix)
    ? /^live\/broadcast\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/owner$/.exec(path.slice(actionPrefix.length))
    : null;
  if (liveOwner) {
    insist(/^Bearer [a-f0-9]{64}$/.test(request.headers.get("authorization") ?? ""), "session_required", 401);
    await emptyBody(request);
    const { page, scope } = namedAuthority(request, planId, settled);
    const contextOf = (config: CommunityConfig) => {
      const ctx = {
        communityId: config.communityId, origin: scope(config), config, service: config.app.origin,
        generation: config.configurationRevision,
      };
      security.set("access-control-allow-origin", page);
      security.set("cache-control", "no-store");
      security.set("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
      security.set("content-type", "application/json");
      return ctx;
    };
    const settledContext = async () => contextOf(await settled());
    const broadcastId = liveOwner[1]!;
    const kept = runningLive?.peek();
    let context: ReturnType<typeof contextOf>;
    let session: Awaited<ReturnType<typeof namedAccountSession>>;
    let running = false;
    if (kept) {
      context = contextOf(kept);
      session = await namedAccountSession(request, db, context, now(), "action", {});
      const row = await readOwnedBroadcast(db, context.communityId, broadcastId, session.account_id);
      running = broadcastIsRunning(row, now());
      if (running) {
        const current = contextOf(await runningLive!.read());
        if (current.origin !== context.origin) {
          context = current;
          session = await namedAccountSession(request, db, context, now(), "action", {});
        } else {
          context = current;
        }
      } else {
        const fresh = await settledContext();
        if (fresh.origin !== context.origin) {
          context = fresh;
          session = await namedAccountSession(request, db, context, now(), "action", {});
        } else {
          context = fresh;
        }
        insist(row !== null, "live_broadcast_not_found", 404);
      }
    } else {
      context = await settledContext();
      session = await namedAccountSession(request, db, context, now(), "action", {});
      const row = await readOwnedBroadcast(db, context.communityId, broadcastId, session.account_id);
      insist(row !== null, "live_broadcast_not_found", 404);
      running = broadcastIsRunning(row, now());
    }
    return new Response(
      JSON.stringify({ communityId: context.communityId, accountId: session.account_id, running }),
      { status: 200, headers: security },
    );
  }
  const route = memberAction(path, request.method, request.headers);
  insist(route && path.startsWith(actionPrefix), "not_found", 404);
  const name = path.slice(actionPrefix.length);
  const board = /^posts\/(0x[0-9a-f]{64})\/leaderboard$/.exec(name);
  if (board) insist(readBoard && request.url === url.origin + url.pathname, "not_found", 404);
  const target = runningLive ? runningLiveTarget(route.method, name) : undefined;
  const { page, authority, scope } = namedAuthority(request, planId, settled);
  const contextOf = (config: CommunityConfig) => {
    const ctx = {
      communityId: config.communityId, origin: scope(config), config, service: config.app.origin,
      generation: config.configurationRevision,
    };
    security.set("access-control-allow-origin", page);
    security.set("cache-control", "no-store");
    security.set("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    return ctx;
  };
  const settledContext = async () => contextOf(await settled());
  const kept = target ? runningLive!.peek() : undefined;
  let context: ReturnType<typeof contextOf>;
  if (request.method === "OPTIONS") {
    context = kept && await hasRunningLive(db, kept.communityId, target!, now())
      ? contextOf(kept)
      : await settledContext();
    if (board) await emptyBody(request);
    security.set("access-control-allow-methods", route.method);
    security.set("access-control-allow-headers", route.fields.join(", "));
    return new Response(null, { status: 204, headers: security });
  }
  const payer = name.startsWith("payer/");
  let session: Awaited<ReturnType<typeof namedAccountSession>> | undefined;
  let noRunningLiveCache = false;
  if (kept) {
    context = contextOf(kept);
    session = payer ? undefined : await namedAccountSession(request, db, context, now(), "action", route);
    if (session && await hasRunningLive(db, context.communityId, target!, now(), session.account_id)) {
      const current = contextOf(await runningLive!.read());
      if (current.origin !== context.origin) {
        context = current;
        session = await namedAccountSession(request, db, context, now(), "action", route);
      } else {
        context = current;
      }
    } else {
      noRunningLiveCache = true;
      const fresh = await settledContext();
      if (fresh.origin !== context.origin) {
        context = fresh;
        session = payer ? undefined : await namedAccountSession(request, db, context, now(), "action", route);
      } else {
        context = fresh;
      }
      if (target?.broadcastId && session)
        insist(await readOwnedBroadcast(db, context.communityId, target.broadcastId, session.account_id) !== null, "live_broadcast_not_found", 404);
    }
  } else {
    context = await settledContext();
    if (board) await emptyBody(request);
    if (board && readBoard) {
      return readBoard(board[1], context.origin, async () => {
        insist((await authority()).origin === context.origin, "community_authority_changed", 409);
      });
    }
    session = payer ? undefined : await namedAccountSession(request, db, context, now(), "action", route);
    if (target) {
      const running = !!session && await hasRunningLive(db, context.communityId, target, now(), session.account_id);
      if (!running) {
        noRunningLiveCache = true;
        if (target.broadcastId && session)
          insist(await readOwnedBroadcast(db, context.communityId, target.broadcastId, session.account_id) !== null, "live_broadcast_not_found", 404);
      }
    }
  }
  const headers = new Headers({ origin: context.service, accept: route.answer.type });
  for (const field of route.fields)
    if (field !== "authorization") headers.set(field, request.headers.get(field)!);
  if (route.upload && headers.has("x-live-capture")) {
    const length = Number(request.headers.get("content-length"));
    insist(Number.isSafeInteger(length) && length > 0 && length <= route.limit, "invalid_live_media");
    headers.set("content-length", String(length));
  }
  if (!route.limit) await emptyBody(request);
  // A private credits page requires both the captured account and the
  // verified session. The browser can supply only the account, never CSRF.
  if (session && name.startsWith("rewards/credits?") && headers.has("x-pirate-reward-owner"))
    headers.set("x-csrf-token", session.csrf_token);
  const inner = new Request(context.service + "/api/" + (payer ? name.slice(6) : name), {
    method: request.method, headers, signal: request.signal,
    ...(route.limit ? { body: request.body, duplex: "half" } : {}),
  } as RequestInit);
  if (session) {
    // The profile write rechecks this same session row inside its DB batch.
    const principal = name === "profile/owner" && request.method === "PUT"
      ? { ...session, profileScope: context.origin }
      : name.startsWith("posts/") ? { ...session, memberScope: { origin: context.origin, scope } } : session;
    bindMemberAction(inner, { communityId: context.communityId, origin: context.service }, principal, context);
  } else {
    bindNamedPayer(inner, page, context.origin, request.headers.get("authorization")?.slice(7));
  }
  let response = await dispatch(inner, noRunningLiveCache ? { noRunningLiveCache: true } : undefined);
  if (session && response.ok && (url.pathname === actionPrefix + "karaoke/tickets" || url.pathname === actionPrefix + "karaoke/attempt"))
    response = await namedTake(response, db, context, session, now);
  insist(response.status < 300 || response.status >= 400, "invalid_member_response", 502);
  for (const key of ["content-type", ...route.answer.fields]) {
    const value = response.headers.get(key);
    if (value) security.set(key, value);
  }
  return new Response(response.body, { status: response.status, headers: security });
}

export async function namedMember(
  request: Request, action: string, db: D1Database, planId: string, security: Headers,
  reply: (body: unknown) => Response, settled: () => Promise<CommunityConfig>,
  verify: VerifyLogin, now: () => number, publisher: (account: string, wallet: string) => Promise<boolean>,
  host: (wallet: string, config: CommunityConfig) => { liveHost?: boolean; livePaid?: boolean },
) {
  const { page, authority } = namedAuthority(request, planId, settled);
  const context = await authority();
  const needsToken = action === "session" || action === "logout" || action === "logout-all";
  if (request.method === "OPTIONS") {
    const requested = request.headers.get("access-control-request-headers")?.toLowerCase()
      .split(",").map(name => name.trim()).sort().join(",");
    insist(request.headers.get("access-control-request-method") === "POST" &&
      requested === (needsToken ? "authorization,content-type" : "content-type"), "wrong_preflight", 403);
    security.set("access-control-allow-methods", "POST");
    security.set("access-control-allow-headers", requested);
    security.set("access-control-allow-origin", page);
    security.set("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    return new Response(null, { status: 204, headers: security });
  }
  insist(request.method === "POST", "method_not_allowed", 405);
  security.set("access-control-allow-origin", page);
  security.set("vary", "Origin");
  insist(needsToken || !request.headers.has("authorization"), "invalid_request");
  const body = await jsonBody(request);
  const fields = ["communityId", "generation"];
  insist(body.communityId === context.communityId && body.generation === context.generation,
    "community_authority_changed", 409);
  if (action === "challenge") {
    exact(body, [...fields, "address"]);
    insist(typeof body.address === "string" && isAddress(body.address), "invalid_wallet");
    await ensureCommunityIdentity(db, { communityId: context.communityId, origin: context.service });
    const at = now(), id = token();
    const message = ordinarySignInMessage(page, getAddress(body.address), token(), at, context);
    await db.prepare(
      "INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at) VALUES(?,?,?,?,?,?)",
    ).bind(id, context.communityId, context.origin, body.address.toLowerCase(), message, at + 300_000).run();
    return reply({ id, message });
  }
  if (action === "verify") {
    exact(body, [...fields, "id", "signature"]);
    return reply(await namedLoginVerify(db, context, text(body.id, 64), text(body.signature, 32768),
      async (subject, message, signature) => {
        if (!await verify(subject, message, signature)) return false;
        insist((await authority()).origin === context.origin, "community_authority_changed", 409);
        return true;
      }, now));
  }
  exact(body, fields);
  insist(needsToken, "not_found", 404);
  const session = await namedAccountSession(request, db, context, now(), action === "logout-all" ? "logout" : action);
  if (action === "logout" || action === "logout-all") {
    const everywhere = action === "logout-all";
    await (everywhere
      ? db.prepare("DELETE FROM community_sessions WHERE account_id=? AND community_id=?")
          .bind(session.account_id, context.communityId)
      : db.prepare("DELETE FROM community_sessions WHERE session_hash=?")
          .bind(session.session_hash)
    ).run();
    return reply(everywhere ? { signedOut: true, everywhere: true } : { signedOut: true });
  }
  const live = host(session.wallet, context.config);
  const ownerModeration = !session.blocked && context.config.controller.toLowerCase() === session.wallet.toLowerCase();
  return reply({
    ...(live.liveHost && { ...live, liveRemainingMs: namedSignInEnd(session) - now() }),
    authenticated: true, communityId: context.communityId, generation: context.generation,
    authorId: session.author_id,
    mossAddress: session.wallet, expiresAt: session.expires_at, expiresInMs: session.expires_at - now(),
    csrf: "", creator: null, pendingConnection: null, publicResults: "unavailable",
    sessionActions: ["logout-all", ...(ownerModeration ? ["owner-moderation"] : [])],
    ...(session.blocked && { blocked: true }),
    publisher: !session.blocked && await publisher(session.account_id, session.wallet),
  });
}
