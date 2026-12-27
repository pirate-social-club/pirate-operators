import { CHAT_HEADER } from "../../../../packages/community/live-chat.ts";
import type { LiveUploadMetadata } from "./live-capture.ts";
import {
  parseHttpDate,
  rememberDeadline,
  remainingDurationMs,
  siteTime,
  type ServerClock,
} from "./live-site-time.ts";
import type {
  ActiveLiveHost,
  LiveBroadcastReadResponse,
  LiveBroadcastView,
  LiveGoLiveResponse,
  LiveSetupCreateResponse,
  LiveSetupReadResponse,
  PublicLiveBroadcastView,
  LiveSetupView,
} from "../../../../packages/community/live.ts";

// The capture gives each file 20 s in total, and the service can hold a segment
// for 5.5 s while its predecessor commits. Allow two complete requests.
const UPLOAD_TIMEOUT_MS = 9_000;
// The service spends at most 60 s on the final playlist before it answers.
const END_TIMEOUT_MS = 90_000;
// Leave time for reconciliation and the first pulse before capture expiry.
const START_TIMEOUT_MS = 5_000;

/** Bound a request without losing the caller's own cancellation. */
async function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new DOMException("live_request_timeout", "TimeoutError")), ms);
  try {
    return await run(outer ? AbortSignal.any([outer, limit.signal]) : limit.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** The server has no room for more of this recording. It may have some again
 * soon, so unlike any other refusal this one is tried again. */
export const LIVE_DISK_FULL = 507;

/** A definitive refusal of this PUT, even if the response body is unreadable. */
export class LiveUploadRejected extends Error {
  readonly status: number;
  constructor(status: number) {
    super("live_upload_rejected");
    this.status = status;
  }
}

/** The server has no room, how much is missing, and by when the paid storage can
 * still start a live. */
export class LiveDiskFull extends Error {
  readonly startByMs?: number;
  readonly missingBytes?: number;
  constructor(startByMs: unknown, missingBytes?: unknown) {
    super("live_disk_full");
    if (Number.isSafeInteger(startByMs)) this.startByMs = startByMs as number;
    if (Number.isSafeInteger(missingBytes)) this.missingBytes = missingBytes as number;
  }
}

async function parse<T>(response: Response): Promise<T> {
  let body: { error?: unknown; startByMs?: unknown; missingBytes?: unknown } | null = null;
  try {
    body = await response.json();
  } catch {
    throw new Error("live_service_unavailable");
  }
  if (!response.ok) {
    if (body?.error === "live_disk_full") throw new LiveDiskFull(body.startByMs, body.missingBytes);
    throw new Error(typeof body?.error === "string" ? body.error : "live_service_unavailable");
  }
  return body as T;
}

/** Same-origin authenticated live setup and host publication transport. */
export function liveClient(
  csrf: () => string,
  transport: (path: string, init: RequestInit, beforeSend?: () => void) => Promise<Response> = fetch,
  clock?: ServerClock,
) {
  let captureId = crypto.randomUUID();
  const time = siteTime();
  const call = async <T>(path: string, init: RequestInit = {}, beforeSend?: () => void) => {
    const headers = new Headers(init.headers);
    if (init.method && !["GET", "HEAD"].includes(init.method)) {
      headers.set("x-csrf-token", csrf());
      if (path !== "/api/live/setup") headers.set("x-live-capture", captureId);
    }
    const sentAt = performance.now();
    const response = await transport(path, { ...init, headers, credentials: "same-origin" }, beforeSend);
    const receivedAt = performance.now();
    const date = response.headers?.get("date") ?? null;
    time.heard(date, sentAt);
    clock?.heard(date, sentAt, receivedAt);
    const { status } = response;
    if (init.method === "PUT" && (status === LIVE_DISK_FULL ||
        (status >= 400 && status < 500 && status !== 408 && status !== 429))) {
      void response.body?.cancel().catch(() => {});
      throw new LiveUploadRejected(status);
    }
    try { return await parse<T>(response); }
    catch (error) {
      if (response.ok && path.endsWith("/go-live")) throw new TypeError("live_service_unavailable");
      throw error;
    }
  };
  return {
    now: time.now,
    async active(): Promise<ActiveLiveHost | null> {
      const reply = await call<{ active: ActiveLiveHost | null }>("/api/live/active", {
        cache: "no-store", signal: AbortSignal.timeout(4_000),
      });
      return reply.active;
    },
    async resume(active: ActiveLiveHost): Promise<LiveBroadcastView> {
      captureId = crypto.randomUUID();
      const send = () => call<LiveBroadcastReadResponse>(`/api/live/broadcast/${active.id}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: active.revision }),
        // The service first finishes uploads left by the previous page, for up to
        // 26 seconds. Giving up sooner could leave this capture holding the live.
        signal: AbortSignal.timeout(30_000),
      });
      const response = await send().catch(error => {
        if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")) return send();
        throw error;
      });
      return response.broadcast;
    },
    async createSetup(input: { requestId: string; title: string }): Promise<LiveSetupView> {
      const reply = await call<LiveSetupCreateResponse>("/api/live/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return reply.setup;
    },
    async readSetup(id: string): Promise<LiveSetupView> {
      const reply = await call<LiveSetupReadResponse>(`/api/live/setup/${id}`);
      return reply.setup;
    },
    async goLive(id: string): Promise<LiveGoLiveResponse> {
      // A reply can stall before headers or while reading JSON. Reconcile
      // with the same setup and capture while the server can still accept
      // a pulse. A late response never owns the recorder.
      // One action gets at most two five-second attempts. A suspended tab
      // can wake after the capture has expired, even on systems where the
      // monotonic clock stopped during sleep.
      const began = performance.now(), wall = Date.now();
      const elapsed = () => Math.max(performance.now() - began, Date.now() - wall);
      const timeout = new DOMException("live_request_timeout", "TimeoutError");
      const start = async () => {
        const at = elapsed();
        const until = Math.min(at + START_TIMEOUT_MS, 2 * START_TIMEOUT_MS);
        const checkDeadline = () => { if (elapsed() >= until) throw timeout; };
        checkDeadline();
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const answer = await Promise.race([
            call<LiveGoLiveResponse>(`/api/live/setup/${id}/go-live`,
              { method: "POST", signal: controller.signal }, checkDeadline),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => { reject(timeout); controller.abort(timeout); }, until - at);
            }),
          ]);
          checkDeadline();
          return answer;
        } finally { clearTimeout(timer); }
      };
      try { return await start(); }
      catch (error) {
        if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")) return start();
        throw error;
      }
    },
    async heartbeat(id: string, failed: boolean, micOff = false): Promise<void> {
      await call(`/api/live/broadcast/${id}/heartbeat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ failed, ...(micOff ? { micOff } : {}) }),
        signal: AbortSignal.timeout(4_000),
      });
    },
    async readBroadcast(id: string): Promise<LiveBroadcastView> {
      const reply = await call<LiveBroadcastReadResponse>(`/api/live/broadcast/${id}`, { signal: AbortSignal.timeout(4_000) });
      return reply.broadcast;
    },
    async uploadFile(id: string, path: string, body: ArrayBuffer, metadata?: LiveUploadMetadata): Promise<void> {
      await within(UPLOAD_TIMEOUT_MS, signal => call(`/api/live/broadcast/${id}/file/${encodeURIComponent(path)}`, {
        method: "PUT",
        signal,
        headers: {
          "content-type": "application/octet-stream",
          "x-live-upload-order": "contiguous",
          ...(metadata?.segmentTiming ? { "x-live-segment-timing": metadata.segmentTiming } : {}),
          ...(metadata ? { "x-live-capture-completed-at-ms": String(metadata.captureCompletedAtMs) } : {}),
        },
        body,
      }), metadata?.signal);
    },
    async endBroadcast(id: string): Promise<LiveBroadcastView> {
      const reply = await within(END_TIMEOUT_MS, signal => call<LiveBroadcastReadResponse>(`/api/live/broadcast/${id}/end`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal,
      }));
      return reply.broadcast;
    },
  };
}

interface ChatReader {
  read(): {
    cursor: string;
    receive: (broadcast: PublicLiveBroadcastView, chat: unknown) => void;
  };
}

type WatchLink = { readonly postId?: string; readonly slug?: string };
function address(link: WatchLink) {
  return link.slug ? `/api/public/live-post/${link.slug}` : `/api/public/live/${link.postId}`;
}

// The public player already asks for this metadata on its own clock. Only a
// mounted chat on that exact link can opt those requests in.
const watching = new Map<WatchLink, ChatReader>();
export function watchLiveChat(link: WatchLink, chat: ChatReader) {
  watching.set(link, chat);
  return () => { watching.delete(link); };
}

export function readPublicLiveBroadcast(
  postId: string,
  transport: typeof fetch = fetch,
  host?: ChatReader,
) {
  return readMetadata(address({ postId }), transport, host);
}

export function readPublicLivePostBySlug(slug: string, transport: typeof fetch = fetch) {
  return readMetadata(address({ slug }), transport);
}

async function readMetadata(path: string, transport: typeof fetch, host?: ChatReader) {
  const viewer = !host && [...watching.keys()].find(link => address(link) === path);
  const reader = host ?? (viewer ? watching.get(viewer) : undefined);
  const chat = reader?.read();
  const response = await transport(path, {
    credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(10_000),
    ...(chat ? { headers: { [CHAT_HEADER]: chat.cursor } } : {}),
  });
  const receivedAt = performance.now();
  const dateMs = parseHttpDate(response.headers?.get("date") ?? null);
  const reply = await parse<{ broadcast: PublicLiveBroadcastView; chat?: unknown }>(response);
  if (reply.broadcast.state === "ended") {
    const remaining = remainingDurationMs(reply.broadcast.replayRemainingMs, reply.broadcast.replayUntilMs, dateMs);
    if (remaining !== undefined) rememberDeadline(reply.broadcast, receivedAt + remaining);
  }
  if (chat && (!viewer || (watching.get(viewer) === reader && address(viewer) === path))) {
    try { chat.receive(reply.broadcast, reply.chat); } catch { /* Keep playback independent. */ }
  }
  return reply.broadcast;
}
