import { getAddress, isAddress } from "viem";
import {
  ensureCommunityIdentity, namedAccountSession, namedLoginVerify, type VerifyLogin,
} from "../packages/community/accounts.ts";
import { exact, hashJson, insist, jsonBody, text, token } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { ordinarySignInMessage, supportsOrdinarySignIn } from "../packages/community/ordinary-sign-in.ts";

export function memberAccess(config: CommunityConfig) {
  if (config.schema !== "pirate.community-config/4" || config.chainId !== 6343 ||
      config.configurationRevision !== 2 || !config.app.memberOrigins?.length) return;
  return { origins: config.app.memberOrigins, generation: config.configurationRevision };
}

/** Only these four actions can use a named page's authority. Never pass the
 * header to cookie handlers or use the public bootstrap as authorization. */
export async function namedMember(
  request: Request, action: string, db: D1Database, planId: string, security: Headers,
  reply: (body: unknown) => Response, settled: () => Promise<CommunityConfig>,
  verify: VerifyLogin, now: () => number,
) {
  const page = request.headers.get("origin");
  insist(page && supportsOrdinarySignIn(page) && !request.headers.has("cookie"), "wrong_origin", 403);
  const authority = async () => {
    const config = await settled(), access = memberAccess(config);
    insist(access?.origins.includes(page), "wrong_origin", 403);
    const { communityId, app } = config;
    // A non-URL scope cannot match the canonical cookie or any payer link.
    const origin = "named-member:" + hashJson([planId, config, page]);
    return { communityId, origin, service: app.origin, generation: config.configurationRevision };
  };
  const context = await authority();
  const needsToken = action === "session" || action === "logout";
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
  const session = await namedAccountSession(request, db, context, now(), action === "logout");
  if (action === "logout") {
    await db.prepare("DELETE FROM community_sessions WHERE session_hash=?").bind(session.session_hash).run();
    return reply({ signedOut: true });
  }
  return reply({
    authenticated: true, communityId: context.communityId, generation: context.generation,
    authorId: session.author_id,
    mossAddress: session.wallet, expiresAt: session.expires_at, expiresInMs: session.expires_at - now(),
    csrf: "", creator: null, pendingConnection: null, publicResults: "unavailable", publisher: false,
  });
}
