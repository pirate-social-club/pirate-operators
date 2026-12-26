import { liveStatusLocale } from "../live-status-locale.ts";
import {
  csrfRefusalMessage,
  readCsrfRefusal,
  recheckSessionOn401,
  recoverSessionCsrf,
} from "../live/session-recheck.ts";
import { ShownError } from "../ui/readable-error.ts";
import type {
  MediaCapability,
  MediaFeedPage,
  OwnerVideoPage,
  MediaIntent,
  MediaStatus,
} from "../../../../packages/community-media/contracts.ts";
export type {
  MediaFeedItem,
  MediaStatus,
  ReadyMedia,
} from "../../../../packages/community-media/contracts.ts";
export interface MediaClient {
  feed(cursor?: string): Promise<MediaFeedPage>;
  /** One public video, as its shared link names it. */
  linked(id: string): Promise<MediaFeedPage>;
  capability(
    songKey: string,
    songRevision: number,
    signal?: AbortSignal,
  ): Promise<{
    publicPosting: MediaCapability;
    privateReview: MediaCapability;
  }>;
  // `account` is whose video it is. The host refuses when another is signed in.
  reserve(intent: MediaIntent, account?: string, signal?: AbortSignal): Promise<MediaStatus>;
  upload(id: string, file: File, signal?: AbortSignal, account?: string): Promise<MediaStatus>;
  status(id: string, account?: string, signal?: AbortSignal): Promise<MediaStatus>;
  retry(id: string, account?: string, signal?: AbortSignal): Promise<MediaStatus>;
  withdraw(id: string, signal?: AbortSignal, account?: string): Promise<MediaStatus>;
  /** Withdraws an unfinished upload. Refused once the host has the whole video. */
  abandon(id: string, account?: string, signal?: AbortSignal): Promise<MediaStatus>;
  revoke?(id: string, signal?: AbortSignal): Promise<void>;
}
/** A parsed HTTP refusal is distinct from a lost or malformed acknowledgement. */
export class MediaHttpError extends ShownError {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(mediaErrorText(code));
    this.name = "MediaHttpError";
    this.status = status;
    this.code = code;
  }
}
const messages = {
  derivative_video_blocked:
    "This song’s owner doesn’t allow videos to be posted to it.",
  media_public_posting_not_permitted:
    "Public video posting is not enabled for this account.",
  song_withdrawn: "This song is no longer available.",
  media_publishing_unavailable:
    "Video posts aren’t available right now. Try later.",
  media_processor_unavailable:
    "Your recording is saved. Try again later.",
  media_processing_failed:
    "That video didn’t work. Choose another.",
  media_source_too_short:
    "The recording must cover the entire selected song segment.",
  media_video_too_short:
    "The picture is shorter than your part of the song.",
  media_commit_outcome_unknown:
    "Couldn’t confirm it. Check before you try again.",
  media_private_policy_unconfigured:
    "Not available here.",
  media_video_invalid:
    "Choose an MP4, MOV or WebM video with a valid picture.",
  media_recording_mismatch:
    "That file didn’t match. Choose it again.",
  media_song_revision_changed:
    "This changed. Reload to continue.",
  media_account_inactive:
    "Reconnect your community account before continuing.",
  media_upload_expired:
    "The upload expired. Start again with the same recording.",
  media_too_large: "That video is too large. Choose one up to 32 MB.",
  media_retry_unavailable:
    "That video didn’t work. Choose another.",
  media_capacity_full:
    "Posting isn’t possible right now. Try again later.",
  // Videos and dances fill the same places, and the answer does not say which.
  // Settings lists only the videos; a dance goes after UNSUBMITTED_TTL_MS.
  media_capacity_full_unfinished:
    "Too many unfinished videos or dances. Withdraw a video in Settings, Your videos. Unfinished dances clear after 2 days.",
  media_capacity_full_community:
    "Too many videos are being posted here. Try later.",
  media_capacity_full_today:
    "You’ve posted the most videos for one day. Try tomorrow.",
  media_capacity_full_dances_today:
    "You’ve sent the most dances for one day. Try tomorrow.",
} as const;
const unknownMessage = "That didn’t work. Try again.";
type MediaMessageKey = keyof typeof messages;
export type MediaMessages = typeof messages & { unknown: typeof unknownMessage };
const known = (code: string): code is MediaMessageKey => Object.hasOwn(messages, code);
let arabic: typeof import("./media-error-locale.ts").mediaErrorsAr | undefined;
/** This file opens with the app, so only a page in Arabic loads the Arabic.
 * Until it has, or if it cannot, the words are English. */
export const mediaErrorsLoaded: Promise<void> = liveStatusLocale() === "ar"
  ? import("./media-error-locale.ts").then((loaded) => { arabic = loaded.mediaErrorsAr; }, () => {})
  : Promise.resolve();
const words = (key: MediaMessageKey) => arabic?.[key][1] ?? messages[key];
/** Why no video may be posted to this song now. Without a reason of its own, it
 * is the account that may not. */
export const postingRefusal = (reason: string) =>
  ["derivative_video_blocked", "song_withdrawn", "media_publishing_unavailable"].includes(reason)
    ? reason
    : "media_public_posting_not_permitted";
export function mediaErrorText(code: string) {
  if (code === "csrf_required") return csrfRefusalMessage("unavailable");
  if (known(code)) return words(code);
  return arabic?.unknown[1] ?? unknownMessage;
}
/** Why a video was refused or failed, or nothing when the code gives no reason. */
export function mediaReason(code?: string): string | undefined {
  return code && known(code) && !["media_processing_failed", "media_retry_unavailable"].includes(code)
    ? words(code)
    : undefined;
}
const CONTROL_TIMEOUT_MS = 15_000;
/** Same-origin session/CSRF transport, supplied a fresh session CSRF getter. */
export function mediaClient(
  csrf: () => string,
  transport: typeof fetch = fetch,
  options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): MediaClient & {
  videos(accountId: string, cursor?: string, signal?: AbortSignal): Promise<OwnerVideoPage>;
  revoke(id: string, signal?: AbortSignal): Promise<void>;
} {
  const timeoutMs = options?.timeoutMs ?? CONTROL_TIMEOUT_MS;
  const bound = (signal?: AbortSignal) =>
    options?.signal && signal ? AbortSignal.any([options.signal, signal]) : (signal ?? options?.signal);
  async function send<T>(
    path: string,
    init: RequestInit = {},
    credentials: RequestCredentials = "same-origin",
  ): Promise<T> {
    const isWrite = Boolean(init.method && !["GET", "HEAD"].includes(init.method));
    const dispatch = (token?: string) => {
      const headers = new Headers(init.headers);
      if (isWrite && token !== undefined) headers.set("x-csrf-token", token);
      return transport(path, {
        ...init,
        headers,
        credentials,
      });
    };
    const sentCsrf = isWrite ? csrf() : undefined;
    let response = await dispatch(sentCsrf);
    let parsed403 = false;
    let refusedBody: Record<string, unknown> | null = null;
    if (credentials === "same-origin" && isWrite && sentCsrf && response.status === 403) {
      const refused = await readCsrfRefusal(response);
      if (refused.csrfRequired) {
        const recovered = await recoverSessionCsrf(sentCsrf);
        if (recovered.kind === "same-account") {
          response = await dispatch(recovered.csrf);
          if (response.status === 403) {
            const again = await readCsrfRefusal(response);
            if (again.csrfRequired) throw new MediaHttpError(403, "csrf_required");
            parsed403 = true;
            refusedBody = again.body;
          }
        } else {
          throw new MediaHttpError(403, "csrf_required");
        }
      } else {
        parsed403 = true;
        refusedBody = refused.body;
      }
    }
    if (response.status === 401 && credentials === "same-origin") void recheckSessionOn401();
    // Retain the HTTP authentication status independently of body decoding.
    // Structured policy refusals keep their original code. Intermediary HTML,
    // empty bodies and rejected/malformed JSON must still produce an auth hold.
    const authenticationStatus =
      response.status === 401 || response.status === 403;
    if (
      !parsed403 &&
      authenticationStatus &&
      !response.headers
        .get("content-type")
        ?.toLowerCase()
        .includes("application/json")
    )
      throw new MediaHttpError(
        response.status,
        "media_authentication_required",
      );
    let body: { error?: unknown } | null;
    if (parsed403) {
      body = refusedBody;
    } else {
      try {
        body = await response.json();
      } catch (error) {
        if (authenticationStatus)
          throw new MediaHttpError(
            response.status,
            "media_authentication_required",
          );
        throw error;
      }
    }
    if (!response.ok)
      throw new MediaHttpError(
        response.status,
        typeof body?.error === "string"
          ? body.error
          : authenticationStatus
            ? "media_authentication_required"
            : "media_service_unavailable",
      );
    return body as T;
  }
  /** Bound control calls and retry once on timeout; file uploads get no short limit. */
  async function call<T>(
    path: string,
    init: RequestInit = {},
    credentials: RequestCredentials = "same-origin",
    retryPath?: string,
  ): Promise<T> {
    const outer = bound(init.signal ?? undefined);
    if (credentials !== "same-origin" || init.method === "PUT")
      return send(path, { ...init, signal: outer }, credentials);
    let timedOut = false;
    const once = async (target: string, req: RequestInit) => {
      if (outer?.aborted) throw outer.reason ?? new DOMException("Aborted", "AbortError");
      const limit = new AbortController();
      const timer = setTimeout(() => limit.abort(new DOMException("media_request_timeout", "TimeoutError")), timeoutMs);
      const stop = () => clearTimeout(timer);
      outer?.addEventListener("abort", stop, { once: true });
      try { return await send<T>(target, { ...req, signal: outer ? AbortSignal.any([outer, limit.signal]) : limit.signal }, credentials); }
      catch (error) { timedOut = limit.signal.aborted; throw error; }
      finally { stop(); outer?.removeEventListener("abort", stop); }
    };
    try { return await once(path, init); }
    catch (error) {
      if (timedOut && !outer?.aborted)
        return once(retryPath ?? path, retryPath ? { headers: init.headers } : init);
      throw error;
    }
  }
  const of = (account?: string): Record<string, string> =>
    account ? { "x-media-account": account } : {};
  return {
    videos: (accountId, cursor, signal) =>
      call<OwnerVideoPage>(
        `/api/media${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
        { cache: "no-store", signal, headers: of(accountId) },
      ),
    feed: (cursor) =>
      call(
        `/api/media/feed${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
        { cache: "no-store" },
        // The feed is the public signed-out readback. Never spend or depend on
        // the author's session to decide whether media is publicly posted.
        "omit",
      ),
    linked: (id) => call(`/api/media/feed?video=${encodeURIComponent(id)}`, { cache: "no-store" }, "omit"),
    capability: (songKey, songRevision, signal) =>
      call(`/api/media/capability?songKey=${encodeURIComponent(songKey)}&songRevision=${songRevision}`, { signal }),
    reserve: (intent, account, signal) =>
      call("/api/media", {
        method: "POST",
        headers: { "content-type": "application/json", ...of(account) },
        body: JSON.stringify(intent),
        signal,
      }),
    upload: (id, file, signal, account) =>
      call(`/api/media/${id}/upload`, { method: "PUT", body: file, signal, headers: of(account) }),
    status: (id, account, signal) => call(`/api/media/${id}`, { headers: of(account), signal }),
    retry: (id, account, signal) =>
      call(`/api/media/${id}/retry`, { method: "POST", headers: of(account), signal }, "same-origin", `/api/media/${id}`),
    abandon: (id, account, signal) =>
      call(`/api/media/${id}?unless=held`, { method: "DELETE", headers: of(account), signal }),
    withdraw: (id, signal, account) =>
      call(`/api/media/${id}`, { method: "DELETE", signal, headers: of(account) }),
    revoke: async (id, signal) => {
      if (!/^[a-f0-9-]{36}$/.test(id))
        throw new MediaHttpError(400, "media_not_found");
      const dispatch = (token: string) =>
        transport(`/api/media/${id}/revoke`, {
          method: "POST",
          headers: { "x-csrf-token": token },
          credentials: "same-origin",
          redirect: "error",
          signal,
        });
      const sentCsrf = csrf();
      let response = await dispatch(sentCsrf);
      let parsed403 = false;
      let refusedBody: Record<string, unknown> | null = null;
      if (sentCsrf && response.status === 403) {
        const refused = await readCsrfRefusal(response);
        if (refused.csrfRequired) {
          const recovered = await recoverSessionCsrf(sentCsrf);
          if (recovered.kind === "same-account") {
            response = await dispatch(recovered.csrf);
            if (response.status === 403) {
              const again = await readCsrfRefusal(response);
              if (again.csrfRequired) throw new MediaHttpError(403, "csrf_required");
              parsed403 = true;
              refusedBody = again.body;
            }
          } else {
            throw new MediaHttpError(403, "csrf_required");
          }
        } else {
          parsed403 = true;
          refusedBody = refused.body;
        }
      }
      if (response.status === 204) return;
      if (response.status === 401) void recheckSessionOn401();
      const authenticationStatus =
        response.status === 401 || response.status === 403;
      if (!response.ok) {
        if (
          !parsed403 &&
          authenticationStatus &&
          !response.headers
            .get("content-type")
            ?.toLowerCase()
            .includes("application/json")
        )
          throw new MediaHttpError(
            response.status,
            "media_authentication_required",
          );
        let code = authenticationStatus
          ? "media_authentication_required"
          : "media_service_unavailable";
        if (parsed403) {
          if (typeof refusedBody?.error === "string") code = refusedBody.error;
        } else {
          try {
            const body = (await response.json()) as { error?: unknown } | null;
            if (typeof body?.error === "string") code = body.error;
          } catch {
            /* Keep safe fallback code when error body is empty or non-JSON. */
          }
        }
        throw new MediaHttpError(response.status, code);
      }
      throw new MediaHttpError(response.status, "media_revoke_unconfirmed");
    },
  };
}
