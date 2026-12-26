import type { D1Database } from "@cloudflare/workers-types";
import { zeroAddress } from "viem";
import { exact, insist, jsonBody, token } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { ordinarySignInMessage } from "../packages/community/ordinary-sign-in.ts";

interface Selection {
  pageOrigin: string;
  serviceOrigin: string;
  communityId: string;
  generation: number;
}

export interface OrdinaryFixture extends Selection {
  approval(): (Selection & { configurationRevision: number; expiresAt: number }) | undefined;
}

const synthetic = /^https:\/\/[a-z][a-z0-9-]{0,62}\.invalid$/;

// Only injected requests with a disposable database. No deployment enables this.
export async function fixtureOrdinaryChallenge(
  request: Request, fixture: OrdinaryFixture, db: D1Database, security: Headers,
  fresh: () => Promise<CommunityConfig>, now: () => number,
) {
  const { pageOrigin, serviceOrigin, communityId, generation } = fixture;
  const preflight = request.method === "OPTIONS";
  const denied = "ordinary_challenge_unavailable";
  insist(
    (preflight || request.method === "POST") &&
    synthetic.test(pageOrigin) && synthetic.test(serviceOrigin) && pageOrigin !== serviceOrigin &&
    request.url === serviceOrigin + "/api/auth/ordinary-challenge" &&
    request.headers.get("origin") === pageOrigin && request.credentials === "omit" &&
    Number.isSafeInteger(generation) && generation > 0, denied, 403,
  );
  // These are synthetic Request objects. A server cannot infer a browser's
  // credentials mode from a missing Cookie header.
  const allowed = preflight
    ? ["origin", "access-control-request-method", "access-control-request-headers"]
    : ["origin", "content-type"];
  request.headers.forEach((_, key) => insist(allowed.includes(key), denied, 403));
  function approved(time: number) {
    const approval = fixture.approval();
    insist(approval && approval.communityId === communityId && approval.serviceOrigin === serviceOrigin &&
      approval.pageOrigin === pageOrigin && approval.generation === generation &&
      Number.isSafeInteger(approval.expiresAt) && approval.expiresAt > time, denied, 403);
    return approval.configurationRevision;
  }
  const revision = approved(now());
  if (preflight) {
    insist(request.body === null && request.headers.get("access-control-request-method") === "POST" &&
      request.headers.get("access-control-request-headers") === "content-type", denied, 403);
  } else {
    insist(request.headers.get("content-type") === "application/json", denied, 403);
    const body = await jsonBody(request, 256);
    exact(body, ["address"]);
    insist(body.address === zeroAddress, denied, 403);
  }

  const config = await fresh();
  const identity = await db.prepare(
    "SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?",
  ).bind(communityId, serviceOrigin).first();
  const time = now();
  insist(identity && config.schema === "pirate.community-config/4" && config.chainId === 6343 &&
    config.app.origin === serviceOrigin && config.communityId === communityId &&
    Number.isSafeInteger(revision) && revision > 0 && revision === config.configurationRevision &&
    approved(time) === revision, denied, 403);

  const headers = new Headers(security);
  headers.set("access-control-allow-origin", pageOrigin);
  if (preflight) {
    headers.set("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    headers.set("access-control-max-age", "0");
    headers.set("access-control-allow-methods", "POST");
    headers.set("access-control-allow-headers", "content-type");
    return new Response(null, { status: 204, headers });
  }

  const id = token(), message = ordinarySignInMessage(pageOrigin, zeroAddress, token(), time);
  // The challenge origin must match its message. The service remains the
  // application identity and its ordinary verifier cannot select this row.
  const saved = await db.prepare(`INSERT INTO login_challenges
    (challenge_id,community_id,community_origin,subject,message,expires_at)
    SELECT ?,community_id,?,?,?,? FROM application_identity
    WHERE id=1 AND community_id=? AND community_origin=?`)
    .bind(id, pageOrigin, zeroAddress, message, time + 300_000, communityId, serviceOrigin).run();
  insist(saved.meta.changes === 1, denied, 403);
  headers.set("vary", "Origin");
  return Response.json({ id, message }, { headers });
}
