// HTTP route handler for Stage 2 native mobile authentication and domain association files.
// Mounted after deployed-origin checks and before static assets and browser /api/ catch-all.

import type { D1Database } from "@cloudflare/workers-types";
import type { AuthContext, VerifyLogin } from "../packages/community/accounts.ts";
import { CommunityError, jsonBody, requestOrigin } from "../packages/community/common.ts";
import { supportsOrdinarySignIn } from "../packages/community/ordinary-sign-in.ts";
import {
  MOBILE_CALLBACK_PATH,
  MOBILE_SCOPE_SET_STUDY_PRIVATE,
  type MobileScopeString,
  buildAppleAppSiteAssociation,
  buildAssetLinks,
  mobileAuthAuthorize,
  mobileAuthBindBrowser,
  mobileAuthChallenge,
  mobileAuthLogout,
  mobileAuthStart,
  mobileAuthToken,
  mobileSessionRead,
  parseMobileAppClients,
} from "../packages/community/mobile-auth.ts";
import { MOBILE_AUTH_BRIDGE_JS } from "./mobile-auth-bridge.generated.ts";

export interface CommunityMobileAuthPorts {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly communityName: string;
  readonly mobileClientsJson?: string;
  readonly signInAvailable?: boolean;
  readonly verifyLogin: VerifyLogin;
  readonly now?: () => number;
}

const MOBILE_PATHS = new Set([
  "/.well-known/assetlinks.json",
  "/.well-known/apple-app-site-association",
  "/mobile/auth",
  "/mobile/auth.js",
  MOBILE_CALLBACK_PATH,
  "/api/mobile/auth/start",
  "/api/mobile/auth/challenge",
  "/api/mobile/auth/authorize",
  "/api/mobile/auth/token",
  "/api/mobile/session",
  "/api/mobile/auth/logout",
]);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function mobileHeaders(security: Headers, extra?: Record<string, string>): Headers {
  const out = new Headers(security);
  out.set("cache-control", "no-store");
  out.set("pragma", "no-cache");
  out.set("x-content-type-options", "nosniff");
  out.delete("access-control-allow-origin");
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      out.set(k, v);
    }
  }
  return out;
}

function mobileJson(value: unknown, status: number, security: Headers, extra?: Record<string, string>): Response {
  return Response.json(value, {
    status,
    headers: mobileHeaders(security, {
      "referrer-policy": "no-referrer",
      ...extra,
    }),
  });
}

async function readMobileJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    return await jsonBody(request, 32 * 1024);
  } catch (error) {
    if (error instanceof CommunityError) {
      throw new CommunityError("invalid_request", 400);
    }
    throw error;
  }
}

function forbidCookieHeader(request: Request): void {
  if (request.headers.get("cookie") !== null) {
    throw new CommunityError("invalid_request", 400);
  }
}

function renderMobileAuthHtml(params: {
  readonly communityName: string;
  readonly appDisplayName: string;
  readonly clientId: string;
  readonly origin: string;
  readonly scope: MobileScopeString;
  readonly transactionId: string;
  readonly csrfToken: string;
}): string {
  const community = escapeHtml(params.communityName);
  const appName = escapeHtml(params.appDisplayName);
  const clientId = escapeHtml(params.clientId);
  const origin = escapeHtml(params.origin);
  const tx = escapeHtml(params.transactionId);
  const csrf = escapeHtml(params.csrfToken);
  const accessDescription =
    params.scope === MOBILE_SCOPE_SET_STUDY_PRIVATE
      ? "Session identity and private spoken Study lessons (session:read study:private). Does not create a web session, publish public results, or authorize spending."
      : "Read-only session identity (session:read)";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to ${appName}</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0c0d10; color: #f5f5f7; display: grid; place-items: center; min-height: 100vh; padding: 20px; box-sizing: border-box; }
  main { width: 100%; max-width: 420px; background: #16181f; border: 1px solid #262936; border-radius: 14px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 14px; color: #c7cbd6; line-height: 1.45; font-size: 14px; }
  dl { margin: 0 0 18px; padding: 12px; background: #101218; border-radius: 10px; font-size: 13px; }
  dt { color: #8c92a4; margin-top: 8px; }
  dt:first-child { margin-top: 0; }
  dd { margin: 2px 0 0; word-break: break-word; color: #f5f5f7; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; }
  button, a.return-link { flex: 1; min-width: 120px; padding: 11px 14px; border-radius: 10px; border: 0; font-weight: 600; font-size: 14px; cursor: pointer; text-align: center; text-decoration: none; }
  #approve { background: #f97316; color: #101218; }
  #cancel { background: #262936; color: #f5f5f7; }
  #status { margin-top: 14px; font-size: 13px; color: #f59e0b; min-height: 18px; }
  a.return-link { display: none; margin-top: 12px; background: #f97316; color: #101218; }
</style>
</head>
<body>
<main id="mobile-auth" data-tx="${tx}" data-csrf="${csrf}" data-origin="${origin}">
  <h1>Sign in to ${appName}</h1>
  <p>Confirm with your MOSS wallet to sign in to ${community} in the native app.</p>
  <dl>
    <dt>Community</dt><dd>${community}</dd>
    <dt>Origin</dt><dd>${origin}</dd>
    <dt>App</dt><dd>${appName} (${clientId})</dd>
    <dt>Requested access</dt><dd>${accessDescription}</dd>
  </dl>
  <div class="actions">
    <button id="approve" type="button">Continue with MOSS</button>
    <button id="cancel" type="button">Cancel</button>
  </div>
  <p id="status" role="status"></p>
  <a id="return-link" class="return-link" rel="noopener noreferrer">Return to ${appName}</a>
</main>
<script src="/mobile/auth.js" defer></script>
</body>
</html>
`;
}

const MOBILE_CALLBACK_FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Return to app</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0c0d10; color: #f5f5f7; display: grid; place-items: center; min-height: 100vh; padding: 20px; box-sizing: border-box; }
  main { width: 100%; max-width: 400px; background: #16181f; border: 1px solid #262936; border-radius: 14px; padding: 24px; }
  h1 { margin: 0 0 8px; font-size: 19px; }
  p { margin: 0; color: #c7cbd6; font-size: 14px; line-height: 1.5; }
</style>
</head>
<body>
<main>
  <h1>Return to the app</h1>
  <p>If your app did not open automatically, close this tab and return to the app to continue.</p>
</main>
</body>
</html>
`;

/** Returns null when the pathname is not a mobile auth or association route. */
export async function communityMobileAuthApi(
  request: Request,
  ports: CommunityMobileAuthPorts,
  security: Headers,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!MOBILE_PATHS.has(url.pathname)) return null;

  const now = ports.now ?? Date.now;

  // Validate configured mobile clients fail-closed before serving any mobile path.
  const clients = parseMobileAppClients(ports.mobileClientsJson, ports.context.origin);
  if (!clients) {
    throw new CommunityError("not_found", 404);
  }
  const signInAllowed =
    ports.signInAvailable ?? supportsOrdinarySignIn(ports.context.origin);
  if (!signInAllowed) {
    throw new CommunityError("sign_in_unavailable", 503);
  }

  if (url.pathname === "/.well-known/assetlinks.json") {
    if (request.method !== "GET" || url.search) {
      throw new CommunityError("not_found", 404);
    }
    const payload = buildAssetLinks(clients);
    if (!payload) throw new CommunityError("not_found", 404);
    return mobileJson(payload, 200, security);
  }

  if (url.pathname === "/.well-known/apple-app-site-association") {
    if (request.method !== "GET" || url.search) {
      throw new CommunityError("not_found", 404);
    }
    const payload = buildAppleAppSiteAssociation(clients);
    if (!payload) throw new CommunityError("not_found", 404);
    return mobileJson(payload, 200, security);
  }

  if (url.pathname === MOBILE_CALLBACK_PATH) {
    if (request.method !== "GET") {
      throw new CommunityError("method_not_allowed", 405);
    }
    return new Response(MOBILE_CALLBACK_FALLBACK_HTML, {
      status: 200,
      headers: mobileHeaders(security, {
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "no-referrer",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      }),
    });
  }

  if (url.pathname === "/mobile/auth.js") {
    if (request.method !== "GET" || url.search) {
      throw new CommunityError("not_found", 404);
    }
    return new Response(MOBILE_AUTH_BRIDGE_JS, {
      status: 200,
      headers: mobileHeaders(security, {
        "content-type": "application/javascript; charset=utf-8",
      }),
    });
  }

  if (url.pathname === "/mobile/auth") {
    if (request.method !== "GET") {
      throw new CommunityError("method_not_allowed", 405);
    }
    const keys = [...url.searchParams.keys()];
    const txId = keys.length === 1 && keys[0] === "tx" ? (url.searchParams.get("tx") ?? "") : "";
    if (!txId) {
      throw new CommunityError("invalid_request", 400);
    }
    const bound = await mobileAuthBindBrowser({
      db: ports.db,
      context: ports.context,
      clients,
      transactionId: txId,
      cookieHeader: request.headers.get("cookie"),
      nowMs: now(),
    });
    const html = renderMobileAuthHtml({
      communityName: ports.communityName,
      appDisplayName: bound.client.displayName,
      clientId: bound.client.clientId,
      origin: ports.context.origin,
      scope: bound.scope,
      transactionId: bound.transactionId,
      csrfToken: bound.csrfToken,
    });
    const outHeaders = mobileHeaders(security, {
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
    });
    if (bound.setCookie) {
      outHeaders.set("set-cookie", bound.setCookie);
    }
    return new Response(html, { status: 200, headers: outHeaders });
  }

  if (url.pathname === "/api/mobile/auth/start") {
    if (request.method !== "POST") {
      throw new CommunityError("method_not_allowed", 405);
    }
    if (url.search) throw new CommunityError("invalid_request", 400);
    forbidCookieHeader(request);
    const body = await readMobileJsonBody(request);
    const started = await mobileAuthStart({
      db: ports.db,
      context: ports.context,
      clients,
      body,
      nowMs: now(),
    });
    return mobileJson(started, 200, security);
  }

  if (url.pathname === "/api/mobile/auth/challenge") {
    if (request.method !== "POST") {
      throw new CommunityError("method_not_allowed", 405);
    }
    if (url.search) throw new CommunityError("invalid_request", 400);
    requestOrigin(request, ports.context.origin);
    const body = await readMobileJsonBody(request);
    const challenge = await mobileAuthChallenge({
      db: ports.db,
      context: ports.context,
      clients,
      cookieHeader: request.headers.get("cookie"),
      csrfHeader: request.headers.get("x-csrf-token"),
      body,
      nowMs: now(),
    });
    return mobileJson(challenge, 200, security);
  }

  if (url.pathname === "/api/mobile/auth/authorize") {
    if (request.method !== "POST") {
      throw new CommunityError("method_not_allowed", 405);
    }
    if (url.search) throw new CommunityError("invalid_request", 400);
    requestOrigin(request, ports.context.origin);
    const body = await readMobileJsonBody(request);
    const authorized = await mobileAuthAuthorize({
      db: ports.db,
      context: ports.context,
      clients,
      cookieHeader: request.headers.get("cookie"),
      csrfHeader: request.headers.get("x-csrf-token"),
      body,
      verifyLogin: ports.verifyLogin,
      now,
    });
    return mobileJson(
      { redirectUri: authorized.redirectUri },
      200,
      security,
      { "set-cookie": authorized.clearCookie },
    );
  }

  if (url.pathname === "/api/mobile/auth/token") {
    if (request.method !== "POST") {
      throw new CommunityError("method_not_allowed", 405);
    }
    if (url.search) throw new CommunityError("invalid_request", 400);
    forbidCookieHeader(request);
    const body = await readMobileJsonBody(request);
    const tokens = await mobileAuthToken({
      db: ports.db,
      context: ports.context,
      clients,
      dpopHeader: request.headers.get("dpop"),
      body,
      nowMs: now(),
    });
    return mobileJson(tokens, 200, security);
  }

  if (url.pathname === "/api/mobile/session") {
    if (request.method !== "GET") {
      throw new CommunityError("method_not_allowed", 405);
    }
    if (url.search) throw new CommunityError("invalid_request", 400);
    forbidCookieHeader(request);
    const session = await mobileSessionRead({
      db: ports.db,
      context: ports.context,
      clients,
      authorizationHeader: request.headers.get("authorization"),
      dpopHeader: request.headers.get("dpop"),
      nowMs: now(),
    });
    return mobileJson(session, 200, security);
  }

  if (url.pathname === "/api/mobile/auth/logout") {
    if (request.method !== "POST") {
      throw new CommunityError("method_not_allowed", 405);
    }
    if (url.search) throw new CommunityError("invalid_request", 400);
    forbidCookieHeader(request);
    const body = await readMobileJsonBody(request);
    await mobileAuthLogout({
      db: ports.db,
      context: ports.context,
      dpopHeader: request.headers.get("dpop"),
      body,
      nowMs: now(),
    });
    return new Response(null, {
      status: 204,
      headers: mobileHeaders(security, { "referrer-policy": "no-referrer" }),
    });
  }

  return null;
}
