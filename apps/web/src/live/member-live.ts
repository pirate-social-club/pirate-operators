import { actionPrefix, chatCursor, memberAction } from "../../../../packages/community/member-actions.ts";
import { recheckSessionOn401 as refreshSession } from "./session-recheck.ts";
import { liveMetadata, phoneRead } from "../../../../packages/community/member-reads.ts";
import { memberFetch, memberGeneration, namedChatLease, namedGrant, publicService } from "./member-service.ts";

// Separate from member login and from the wallet's payment recovery data.
// One tab can follow an invitation to its own order, including after reload.
const storage = "pirate.named-payer";
let current: { scope: string; link: string; token: string; csrf?: string } | undefined;
function save(value: typeof current) {
  current = value;
  try {
    sessionStorage.removeItem(storage);
    if (value) sessionStorage.setItem(storage, JSON.stringify(value));
  } catch { /* Keep this page usable without storage. */ }
}

if (publicService && globalThis.window?.pirateAddressGuard)
  window.addEventListener("pirate-address-lost", () => save(undefined));

async function payerRequest(path: string, init: RequestInit, guard: NonNullable<Window["pirateAddressGuard"]>) {
  const scope = namedGrant(), link = location.hash.slice(2);
  if (!scope || !/^live-(invite|payment)\/[a-f0-9]{64}$/.test(link)) throw Error("Invalid payer link");
  const target = actionPrefix + "payer/" + path.slice(5);
  const method = init.method ?? "GET", headers = new Headers(init.headers);
  const csrf = headers.get("x-csrf-token");
  headers.delete("x-csrf-token");
  headers.delete("x-live-payer");
  if (headers.has("authorization") || init.credentials === "include") throw Error("Invalid payer request");
  const opening = path.endsWith("/challenge") || path.endsWith("/verify");
  if (!current) {
    try { current = JSON.parse(sessionStorage.getItem(storage) ?? "null") ?? undefined; }
    catch { /* No saved payer. */ }
  }
  const session = current;
  if (!opening) {
    if (!session || session.scope !== scope || session.link !== link ||
        (method === "POST" && (!csrf || csrf !== session.csrf))) return new Response(null, { status: 401 });
    headers.set("authorization", "Bearer " + session.token);
  }
  const rule = memberAction(target, method, headers);
  if (!rule || !!rule.limit !== (init.body != null) ||
      [...headers.keys()].some(field => !rule.fields.includes(field))) throw Error("Invalid payer request");
  const active = () => scope === namedGrant() && link === location.hash.slice(2) && session === current;
  const response = await guard((url, options) => {
    if (!active()) throw Error("Payer changed");
    return fetch(url, options);
  }, publicService + target, {
    ...init, headers, credentials: "omit", mode: "cors", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
  });
  if (!response.ok) {
    if (active() && response.status === 401 && !opening) save(undefined);
    return response;
  }
  if (!path.startsWith("/api/live/payer/")) return response;
  const { token, ...body } = await response.json();
  init.signal?.throwIfAborted();
  if (!active()) throw Error("Payer changed");
  const next = path.endsWith("/continue");
  if (next || path.endsWith("/verify")) {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) ||
        (next && !/^\/api\/public\/live-payment\/[a-f0-9]{64}$/.test(body.sponsorUrl)))
      throw Error("Invalid payer session");
    save({ scope, link: next ? "live-payment/" + body.sponsorUrl.slice(-64) : link, token, csrf: body.csrf });
  } else if (path.endsWith("/sign-out")) save(undefined);
  else if (method === "GET" && session) save({ ...session, csrf: body.csrf });
  return Response.json(body, { headers: response.headers });
}

export const namedChat = publicService && memberGeneration && globalThis.window?.pirateAddressGuard
  ? { fetch: (path: RequestInfo | URL, init?: RequestInit) => liveFetch(String(path), init), lease: namedChatLease }
  : undefined;

let retryCursorAt = 0;
export async function liveFetch(path: string, init: RequestInit = {}, beforeSend?: () => void) {
  if (!publicService) return fetch(path, init);
  const guard = window.pirateAddressGuard;
  if (!guard || !memberGeneration) throw Error("Live unavailable");
  if (path.startsWith("/api/public/live") && phoneRead(path) === "json" && (init.method ?? "GET") === "GET") {
    const read = (headers?: HeadersInit) => guard(fetch, publicService + path, { signal: init.signal, headers,
      cache: "no-store", mode: "cors", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    const cursor = liveMetadata(path) && new Headers(init.headers).get("x-live-chat");
    if (cursor && chatCursor.test(cursor) && performance.now() >= retryCursorAt) {
      try {
        const response = await read({ "x-live-chat": cursor });
        if (response.status !== 403) return response;
      } catch (error) {
        if (!(error instanceof TypeError) || init.signal?.aborted) throw error;
      }
      // A refused preflight looks like a network failure. Keep the player's
      // poll clock and skip the optional header for the next few reads.
      retryCursorAt = performance.now() + 30000;
    }
    return read();
  }
  if (path.startsWith("/api/live/payer/") || new Headers(init.headers).has("x-live-payer"))
    return payerRequest(path, init, guard);
  if (init.body instanceof ArrayBuffer) init = { ...init, body: new Blob([init.body]) };
  // The address guard can release a queued start before its timeout
  // callback runs after sleep. Check at the actual dispatch boundary.
  const response = await memberFetch(path, init, beforeSend && ((url, options) => {
    beforeSend();
    return fetch(url, options);
  }));
  // Update the tab and its renewal timer after the server extends this lease.
  if (response.ok && (path === "/api/live/setup" || path.endsWith("/go-live"))) void refreshSession();
  return response;
}
