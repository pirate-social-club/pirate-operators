import type { CommunityClientConfig } from "../api-contract.ts";
import type { EarlyReads } from "./early-read.ts";

function https(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("Invalid community service origin"); }
  if (url.protocol !== "https:" || value !== url.origin)
    throw new Error("Invalid community service origin");
  return url;
}

/** The service address is a fetch destination only. Snapshot it and the
 * canonical name before any response arrives. Older pages pin them together. */
function publicOrigin() {
  const reads = (globalThis as { pirateEarlyReads?: EarlyReads }).pirateEarlyReads;
  const value = reads instanceof Map && Object.hasOwn(reads, "publicService")
    ? reads.publicService
    : globalThis.document?.documentElement?.getAttribute("data-community-service");
  if (value == null) return "";
  https(value);
  return value === location.origin ? "" : value;
}
export const publicService = publicOrigin();

function canonicalOrigin() {
  if (!publicService) return "";
  const reads = (globalThis as { pirateEarlyReads?: EarlyReads }).pirateEarlyReads;
  const value = reads instanceof Map && Object.hasOwn(reads, "publicService")
    ? reads.communityOrigin : document.documentElement.getAttribute("data-community-origin");
  if (value == null) return publicService;
  const url = https(value);
  if (!/[a-z]$/.test(url.hostname)) throw new Error("Invalid community name");
  return url.origin;
}
export const communityOrigin = canonicalOrigin();

// Both entry points use the first script's pair. A reply from the selected
// service can never supply the identity that the page expects it to serve.
function expectedCommunity(): string | null {
  if (!publicService) return null;
  const reads = (globalThis as { pirateEarlyReads?: EarlyReads }).pirateEarlyReads;
  const value = reads instanceof Map && Object.hasOwn(reads, "publicService")
    ? reads.expectedCommunityId
    : document.documentElement.getAttribute("data-community-id");
  return value && /^0x[0-9a-f]{64}$/.test(value) ? value : null;
}
export const expectedCommunityId = expectedCommunity();

function generation() {
  if (!publicService || !expectedCommunityId) return null;
  const reads = (globalThis as { pirateEarlyReads?: EarlyReads }).pirateEarlyReads;
  if (reads instanceof Map && Object.hasOwn(reads, "publicService")) return reads.memberGeneration ?? null;
  const value = document.documentElement.getAttribute("data-member-generation");
  return value === "2" ? 2 : null;
}
export const memberGeneration = generation();
let approved = false;
let session: { token: string } | undefined;
let attempt = 0;

export function forgetNamedSession() {
  session = undefined;
  attempt++;
}

/** Called after validating the public community and feed. A stale page cannot
 * follow a service into a new generation. A reload starts without a session. */
export function configureNamedMember(boot: CommunityClientConfig) {
  const grant = boot.memberAccess;
  approved = !!(publicService && expectedCommunityId && memberGeneration &&
    boot.communityId === expectedCommunityId && boot.canonicalOrigin === communityOrigin && /[a-z]$/.test(https(communityOrigin).hostname) &&
    grant?.generation === memberGeneration && Array.isArray(grant.origins) &&
    location.protocol === "https:" && /[a-z]$/.test(location.hostname) && grant.origins.includes(location.origin));
  if (!approved) forgetNamedSession();
  return approved;
}

async function namedRequest(path: string, init: RequestInit, transport: typeof fetch) {
  const read = path === "/api/session", logout = path === "/api/logout";
  const headers = new Headers(init.headers);
  if (init.credentials === "include" || (read
    ? (init.method ?? "GET") !== "GET" || init.body != null ||
      [...headers].some(([key, value]) => key !== "accept" || value !== "application/json")
    : init.method !== "POST" || typeof init.body !== "string" || headers.get("content-type") !== "application/json" ||
      [...headers.keys()].some(key => key !== "content-type")))
    throw new Error("Invalid named member request");
  const body = read ? {} : JSON.parse(init.body as string);
  const action = read ? "session" : logout ? "logout" : path === "/api/auth/challenge" ? "challenge" : "verify";
  const keys = action === "challenge" ? ["address"] : action === "verify" ? ["id", "signature"] : [];
  if (!body || Array.isArray(body) || typeof body !== "object" ||
      Object.keys(body).length !== keys.length || keys.some(key => typeof body[key] !== "string"))
    throw new Error("Invalid named member request");
  const current = session;
  if (logout) session = undefined;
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
  });
  if (read && session === current && [401, 403, 409].includes(response.status)) session = undefined;
  if (read && response.ok) {
    const view = await response.clone().json() as { communityId?: string; generation?: number };
    if (current !== session || view.communityId !== expectedCommunityId || view.generation !== memberGeneration) {
      if (current === session) forgetNamedSession();
      return new Response(null, { status: 401 });
    }
  }
  if (action !== "verify" || !response.ok) return response;
  const result = await response.json() as { token?: string };
  if (!approved || request !== attempt || init.signal?.aborted ||
      typeof result.token !== "string" || !/^[0-9a-f]{64}$/.test(result.token))
    throw new Error("Invalid named member verification");
  session = { token: result.token };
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

const client = "/.well-known/pirate-client.json";
const identity = "/.well-known/pirate-community.json";
const publicReads = new Set([
  client, identity, "/api/public/community", "/api/capabilities/opening", "/api/capabilities",
  "/api/feed", "/api/media/feed",
]);

function publicRead(path: string) {
  return publicReads.has(path) ||
    /^\/api\/public\/posts\/0x[0-9a-f]{64}(?:\/proof)?$/.test(path) ||
    /^\/api\/public\/authors\?ids=0x[0-9a-f]{64}(?:,0x[0-9a-f]{64}){0,31}$/.test(path) ||
    /^\/api\/public\/songs\?after=0x[0-9a-f]{64}$/.test(path) ||
    /^\/api\/media\/feed\?author=0x[0-9a-f]{64}(?:&cursor=[^&#?]+)?$/.test(path) ||
    /^\/api\/media\/feed\?(?:cursor|video)=[^&#?]+$/.test(path);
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

  if (communityOrigin !== publicService) {
    // Fetch implementations may include the destination in a failure message.
    const send = transport;
    transport = async (input, options) => {
      try { return await send(input, options); }
      catch {
        options?.signal?.throwIfAborted();
        throw new TypeError("Community service unavailable");
      }
    };
  }
  if (approved && ["/api/auth/challenge", "/api/auth/verify", "/api/session", "/api/logout"].includes(path))
    return namedRequest(path, init, transport);

  // All public reads stay anonymous, including after a named sign-in.
  const headers = new Headers(init.headers);
  if (!publicRead(path) || (init.method ?? "GET") !== "GET" ||
      init.body != null || init.credentials === "include" ||
      [...headers].some(([key, value]) => key !== "accept" || value !== "application/json"))
    throw new Error("Community request requires the page origin");
  return transport(publicService + path, {
    headers, signal: init.signal, cache: "no-store",
    credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
  });
}

/** Keep the path in the feed for sharing. Only the player needs the service. */
export function publicVideoSource(item: { id: string; playbackUrl: string }) {
  if (!publicService) return item.playbackUrl;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item.id) ||
      item.playbackUrl !== `/api/media/${item.id}/playback`)
    throw new Error("Invalid public video path");
  return publicService + item.playbackUrl;
}
