import { namedHost } from "../../../../packages/community/named-host.ts";
import type { CommunityClientConfig } from "../api-contract.ts";
import { client, identity, publicAuthor, publicRead } from "../../../../packages/community/member-reads.ts";
import type { EarlyReads } from "./early-read.ts";

declare global {
  interface Window {
    /** A manual retry wakes a sleeping check, without starting another one. */
    pirateAddressRetry?: () => void;
    /** Undefined on the synchronous path, including during a tap. */
    pirateMediaWait?: (tap?: HTMLMediaElement) => Promise<void> | undefined;
    pirateAddressGuard?: (send: typeof fetch, input: RequestInfo | URL, options?: RequestInit) => Promise<Response>;
  }
}

export function permanentRefusal(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function openingFailure(error: unknown, shown: () => boolean) {
  if (globalThis.window?.pirateAddressGuard && !permanentRefusal(error))
    window.dispatchEvent(new CustomEvent("pirate-opening-failed", { detail: shown }));
}

function https(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("Invalid community service origin"); }
  if (url.protocol !== "https:" || value !== url.origin)
    throw new Error("Invalid community service origin");
  return url;
}

// All four fields, including the generation gating named chat, must come
// from one startup snapshot. A service response cannot supply these values.
const reads = (globalThis as { pirateEarlyReads?: EarlyReads }).pirateEarlyReads;
const pinned = reads instanceof Map && Object.hasOwn(reads, "publicService") ? reads : undefined;
const attribute = (key: string) => globalThis.document?.documentElement?.getAttribute("data-" + key);

function publicOrigin() {
  const value = pinned ? pinned.publicService : attribute("community-service");
  if (value == null) return "";
  https(value);
  return value === location.origin ? "" : value;
}
export const publicService = publicOrigin();

function canonicalOrigin() {
  if (!publicService) return "";
  // The early script already validated an explicit name. Its fallback can
  // still be a numeric destination for an older anonymous page.
  if (pinned) return pinned.communityOrigin ?? publicService;
  const value = attribute("community-origin");
  if (value == null) return publicService;
  const url = https(value);
  if (!namedHost(url.hostname)) throw new Error("Invalid community name");
  return url.origin;
}
export const communityOrigin = canonicalOrigin();

const id = publicService && (pinned ? pinned.expectedCommunityId : attribute("community-id"));
export const expectedCommunityId = id && /^0x[0-9a-f]{64}$/.test(id) ? id : null;
export const memberGeneration = !expectedCommunityId ? null : pinned ? pinned.memberGeneration ?? null
  : attribute("member-generation") === "2" ? 2 : null;
const tabScope = "pirate.named-member.scope", tabToken = "pirate.named-member.token";
let scope = "";
export const namedGrant = () => scope;
let session: { token: string; marker: string; until: number; stored: boolean; chat?: AbortController } | undefined;

// Chat can cancel work owned by a tab without ever reading its bearer.
export function namedChatLease(marker: string) {
  if (scope && session?.marker === marker && session.until > Date.now())
    return { signal: (session.chat ??= new AbortController()).signal, until: session.until };
}

function replaceSession(token?: string, until = 0, stored = true) {
  const previous = session;
  session = token ? { token, marker: crypto.randomUUID(), until, stored } : undefined;
  // Back still invalidates queued commands and requires a fresh session read
  // for the new marker. Only the same unexpired login owns the earlier retry.
  if (previous && session && previous.token === token && previous.until > Date.now()) session.chat = previous.chat;
  else previous?.chat?.abort();
}

let attempt = 0;
// The standalone early script can issue only public reads. Only the main
// application installs a loader after it has verified the community.
type Actions = () => Promise<typeof import("./member-actions.ts")>;
let actions: Actions | undefined;

function clearTab() {
  try {
    sessionStorage.removeItem(tabToken);
    sessionStorage.removeItem(tabScope);
  } catch { /* Storage can be disabled. */ }
}

export function forgetNamedSession() {
  replaceSession();
  attempt++;
  clearTab();
}

if (publicService && globalThis.window?.pirateAddressGuard)
  window.addEventListener("pirate-address-lost", () => {
    scope = "";
    forgetNamedSession();
  });

function save(token: string, remaining: number) {
  const until = Date.now() + remaining;
  let stored = false;
  try {
    sessionStorage.removeItem(tabToken);
    sessionStorage.setItem(tabScope, JSON.stringify({ scope, until }));
    sessionStorage.setItem(tabToken, token);
    stored = true;
  } catch { clearTab(); }
  // Parallel reads of the same session may both confirm it.
  if (session?.token === token) Object.assign(session, { until, stored });
  else replaceSession(token, until, stored);
}

function restore() {
  try {
    // Check the public metadata before reading any bearer value.
    const grant = JSON.parse(sessionStorage.getItem(tabScope) ?? "null");
    if (scope && grant?.scope === scope && Number.isSafeInteger(grant.until) && grant.until > Date.now()) {
      const token = sessionStorage.getItem(tabToken);
      if (token && /^[a-f0-9]{64}$/.test(token)) {
        replaceSession(token, grant.until);
        return;
      }
    }
  } catch { /* Missing, corrupt or disabled storage. */ }
  forgetNamedSession();
}

/** A cached document may have been put away before a later page signed out. */
export function resumeNamedSession() {
  if (session?.stored || !session) restore();
}

function authority(boot: CommunityClientConfig) {
  const grant = boot.memberAccess;
  if (!publicService || !expectedCommunityId || !memberGeneration ||
      boot.communityId !== expectedCommunityId || boot.canonicalOrigin !== communityOrigin ||
      !namedHost(https(communityOrigin).hostname) || grant?.generation !== memberGeneration ||
      !/^0x[0-9a-f]{64}$/.test(grant.authority) || !Array.isArray(grant.origins) ||
      location.protocol !== "https:" || !namedHost(location.hostname) || !grant.origins.includes(location.origin)) return "";
  return JSON.stringify([location.origin, expectedCommunityId, communityOrigin, memberGeneration, grant.authority]);
}

/** Restore only after validating the public community and feed. A session
 * read must still confirm the account before the page treats it as signed in. */
export function configureNamedMember(boot: CommunityClientConfig, load?: Actions) {
  const next = authority(boot);
  const first = !scope;
  if (!next || (!first && scope !== next)) forgetNamedSession();
  scope = next;
  actions = next ? load : undefined;
  if (scope && first) restore();
  return !!scope;
}

async function namedRequest(path: string, init: RequestInit, transport: typeof fetch) {
  const read = path === "/api/session", logout = path === "/api/logout" || path === "/api/logout-all";
  const headers = new Headers(init.headers);
  if (logout && session && headers.get("x-csrf-token") === session.marker) headers.delete("x-csrf-token");
  if (init.credentials === "include" || (read
    ? (init.method ?? "GET") !== "GET" || init.body != null ||
      [...headers].some(([key, value]) => key !== "accept" || value !== "application/json")
    : init.method !== "POST" || typeof init.body !== "string" || headers.get("content-type") !== "application/json" ||
      [...headers.keys()].some(key => key !== "content-type")))
    throw new Error("Invalid named member request");
  const body = read ? {} : JSON.parse(init.body as string);
  const action = read ? "session" : path === "/api/logout-all" ? "logout-all" : path === "/api/logout" ? "logout"
    : path === "/api/auth/challenge" ? "challenge" : "verify";
  const keys = action === "challenge" ? ["address"] : action === "verify" ? ["id", "signature"] : [];
  if (!body || Array.isArray(body) || typeof body !== "object" ||
      Object.keys(body).length !== keys.length || keys.some(key => typeof body[key] !== "string"))
    throw new Error("Invalid named member request");
  if (session && session.until <= Date.now()) forgetNamedSession();
  const current = session;
  if (path === "/api/logout") forgetNamedSession();
  const request = read ? attempt : ++attempt;
  if ((read || logout) && !current) return new Response(null, { status: 401 });
  const response = await transport(publicService + "/api/named/" + action, {
    method: "POST", headers: {
      "content-type": "application/json",
      ...((read || logout) && current && { authorization: "Bearer " + current.token }),
    },
    body: JSON.stringify({ ...body, communityId: expectedCommunityId, generation: memberGeneration }),
    signal: init.signal, mode: "cors", credentials: "omit", cache: "no-store", redirect: "error",
    referrerPolicy: "no-referrer",
  }).catch(async failure => {
    if (read && session === current && !init.signal?.aborted) {
      // Removal can hide the refusal behind CORS. Check the anonymous
      // bootstrap before treating it as a temporary network outage.
      const boot = await memberFetch(client, { signal: init.signal }, transport)
        .then(answer => answer.ok ? answer.json() as Promise<CommunityClientConfig> : null)
        .catch(() => null);
      if (boot && session === current && authority(boot) !== scope) {
        forgetNamedSession();
        scope = "";
        return new Response(null, { status: 401 });
      }
    }
    throw failure;
  });
  if (read && session === current && [401, 403, 409].includes(response.status)) forgetNamedSession();
  if (read && response.ok) {
    const view = await response.clone().json() as { communityId?: string; generation?: number; expiresInMs: number };
    if (!current || current !== session || view.communityId !== expectedCommunityId || view.generation !== memberGeneration ||
        !Number.isSafeInteger(view.expiresInMs) || view.expiresInMs <= 0) {
      if (current === session) forgetNamedSession();
      return new Response(null, { status: 401 });
    }
    save(current.token, view.expiresInMs);
    // This value fences stale UI commands locally. It never goes on the wire.
    if (globalThis.window?.pirateAddressGuard) return Response.json({ ...view, csrf: current.marker });
  }
  if (action === "logout-all") {
    if (!response.ok) return response;
    const confirmed = await response.clone().json().catch(() => null) as { signedOut?: unknown; everywhere?: unknown } | null;
    if (confirmed?.signedOut === true && confirmed.everywhere === true) {
      if (session === current) forgetNamedSession();
      return response;
    }
    return Response.json({ error: "logout_all_unconfirmed" }, { status: 502 });
  }
  if (action !== "verify" || !response.ok) return response;
  const result = await response.json() as { token?: string; expiresInMs: number };
  if (!scope || request !== attempt || init.signal?.aborted ||
      !Number.isSafeInteger(result.expiresInMs) || result.expiresInMs <= 0 ||
      typeof result.token !== "string" || !/^[0-9a-f]{64}$/.test(result.token))
    throw new Error("Invalid named member verification");
  save(result.token, result.expiresInMs);
  return Response.json({ authenticated: true });
}

/** The UI replaces this timer when a read returns the renewed session.
 * During a brief outage the original deadline still applies. */
export function keepNamedSession(remaining: number, renew: () => Promise<unknown>, expire: () => void) {
  let closed = false;
  const close = () => {
    closed = true;
    clearTimeout(deadline);
    clearTimeout(next);
  };
  const deadline = setTimeout(() => {
    close();
    expire();
  }, remaining);
  const ask = async () => {
    try { await renew(); } catch { /* Stay signed in until the deadline. */ }
    if (!closed) next = setTimeout(ask, 30_000);
  };
  let next = setTimeout(ask, Math.max(30_000, remaining / 2));
  return close;
}

/** Only member service calls enter here. Never rewrite navigation, code,
 * provider requests or a URL supplied by a response. */
export function memberFetch(
  path: string,
  init: RequestInit = {},
  transport?: typeof fetch,
): Promise<Response> {
  try {
    // An async wrapper would delay the first body read even for a settled response.
    return sendMemberRequest(path, init, transport);
  } catch (error) {
    return Promise.reject(error);
  }
}

function sendMemberRequest(path: string, init: RequestInit, transport = fetch) {
  if ((path !== client && path !== identity && !path.startsWith("/api/")) || /[\\\x00-\x1f#]/.test(path))
    throw new Error("Invalid community service path");
  if (!publicService)
    return transport(path, { ...init, mode: "same-origin" });

  const tab = session;
  const guardedPublicRead = globalThis.window?.pirateAddressGuard &&
    (path === "/api/live/posts" || /^\/api\/public\/posts\/0x[a-f0-9]{64}\/audio$/.test(path) || (memberGeneration && publicAuthor(path)));
  if (scope && actions && tab && globalThis.window?.pirateAddressGuard && !guardedPublicRead && !publicRead(path) &&
      !["/api/auth/challenge", "/api/auth/verify", "/api/session", "/api/logout", "/api/logout-all"].includes(path))
    return actions().then(({ postFromPage }) =>
      postFromPage(publicService, path, init, transport, tab, () => session));

  if (communityOrigin !== publicService) {
    // Fetch implementations may include the destination in a failure message.
    const send = transport;
    const guard = globalThis.window?.pirateAddressGuard;
    transport = async (input, options) => {
      try {
        const response = await (guard ? guard(send, input, options) : send(input, options));
        // The API rejects authentication failures at headers. Leave the original
        // body for media callers that also understand structured policy errors.
        if (response.status === 401 || response.status === 403) return response;
        // Preserve the status even when the entrance sends a plain or cut refusal.
        if ((options?.method ?? "GET") !== "GET" || response.status < 400 || response.status >= 500) return response;
        const json = response.headers.get("content-type")?.includes("application/json");
        // Public readers need the status before a slow error body can time out.
        if (json && permanentRefusal(response) && publicRead(path)) return response;
        return json && await response.clone().json().catch(() => null)
          ? response : Response.json({}, { status: response.status });
      } catch {
        options?.signal?.throwIfAborted();
        throw new TypeError("Community service unavailable");
      }
    };
  }
  if (scope && ["/api/auth/challenge", "/api/auth/verify", "/api/session", "/api/logout", "/api/logout-all"].includes(path))
    return namedRequest(path, init, transport);

  // All public reads stay anonymous, including after a named sign-in.
  const headers = new Headers(init.headers);
  if ((!guardedPublicRead && !publicRead(path)) || (init.method ?? "GET") !== "GET" ||
      init.body != null || init.credentials === "include" ||
      [...headers].some(([key, value]) => key !== "accept" || value !== "application/json"))
    throw new Error("Community request requires the page origin");
  return transport(publicService + path, {
    headers, signal: init.signal, cache: "no-store",
    credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
  });
}

// Only the server knows the current grant. Without its answer, and on a named
// page, a shared link keeps the address of the page itself.
let shareOrigin = "";
export function keepShareOrigin<T>(caps: T): T {
  const value = (caps as { shareOrigin?: unknown } | null)?.shareOrigin;
  shareOrigin = !publicService && typeof value === "string" ? value : "";
  return caps;
}
/** For a shared Live page, which reads no capabilities of its own. */
export async function loadShareOrigin() {
  if (publicService) return;
  const response = await memberFetch("/api/capabilities/opening",
    { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" } });
  if (response.ok) keepShareOrigin(await response.json());
}
export function shareLink(address: string) {
  const url = new URL(address, location.origin);
  return (shareOrigin || url.origin) + url.pathname + url.search + url.hash;
}

export const videoLink = (id: string) => `${location.origin}/#video-${id}`;

// A named page serves the share link. The playback path exists only at
// the fetching address, which must stay out of reports and the clipboard.
export function videoReportLink(item: { id: string; playbackUrl: string }) {
  return publicService ? videoLink(item.id) : new URL(item.playbackUrl, location.origin).href;
}

/** Keep the path in the feed for sharing. Only the player needs the service. */
export function publicVideoSource(item: { id: string; playbackUrl: string }) {
  if (!publicService) return item.playbackUrl;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item.id) ||
      item.playbackUrl !== `/api/media/${item.id}/playback`)
    throw new Error("Invalid public video path");
  return publicService + item.playbackUrl;
}
