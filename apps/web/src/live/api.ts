import type {
  CommunityCapabilities,
  CommunityDanceCapability,
  CommunityDanceCapabilityV1,
  CommunityDanceCapabilityV2,
  CommunityDanceMediaCapability,
  CommunityClientConfig,
  CommunityFeed,
  CommunityLivePosts,
  CommunitySongPage,
  CommunitySessionView,
  CommunityUploadView,
  CommunityJobView,
} from "../api-contract.ts";
import { earlyRead } from "./early-read.ts";
import {
  csrfRefusalMessage,
  readCsrfRefusal,
  recheckSessionOn401,
  recoverSessionCsrf,
} from "./session-recheck.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import { ShownError } from "../ui/readable-error.ts";
import { chainWaitCode, chainWaitWords } from "./chain-wait.ts";
import {
  OLD_PAYMENT_MESSAGE,
  PAY_ONCE_MISSING_MESSAGE,
} from "../../../../packages/rewards/pay-once.ts";
export type {
  CommunityClientConfig,
  CommunityFeed,
  CommunityLivePosts,
  CommunitySongPage,
  CommunitySessionView,
  CommunityUploadView,
  CommunityJobView,
};

/** Status is available at headers; callers must not wait for an auth error body. */
export class CommunityRequestError extends ShownError {
  readonly status: number;
  readonly code: string | undefined;
  /** How long the server asks to wait, where it says so. */
  readonly retryAfterSeconds: number | undefined;
  constructor(message: string, status: number, code?: string, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
function rejectAuthentication(response: Response, path: string) {
  if (response.status === 401 && path !== "/api/session") void recheckSessionOn401();
  if (response.status === 401 || response.status === 403)
    throw new CommunityRequestError(
      response.status === 401
        ? "Sign in to continue."
        : "Couldn’t load the community.",
      response.status,
    );
}

export async function get<T>(
  path: string,
  options: {
    timeoutMs?: number;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const early = options.headers || options.timeoutMs ? undefined : earlyRead(path, options.signal);
  const response = await (early ?? fetch(path, {
    credentials: "same-origin",
    headers: { accept: "application/json", ...options.headers },
    cache: "no-store",
    ...(options.timeoutMs || options.signal
      ? {
          signal: options.timeoutMs
            ? options.signal
              ? AbortSignal.any([
                  options.signal,
                  AbortSignal.timeout(options.timeoutMs),
                ])
              : AbortSignal.timeout(options.timeoutMs)
            : options.signal,
        }
      : {}),
  }));
  if (!response.ok) {
    rejectAuthentication(response, path);
    const error = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    // The server's code and status reach the page, which decides what to show.
    throw new CommunityRequestError(
      error.error === "community_registration_confirming"
        ? "Almost ready. Try again shortly."
        : error.error === "study_account_changed"
          ? messages.study_account_changed
          : chainWaitCode(error.error)
            ? chainWaitWords().action
            : "Couldn’t load the community.",
      response.status,
      error.error,
    );
  }
  return response.json() as Promise<T>;
}
/** Rounded down, so that the time it names is always accepted. */
function longest(ms: number) {
  const hours = Math.floor(ms / 3_600_000);
  return hours < 48 ? `${hours} ${hours === 1 ? "hour" : "hours"}` : `${Math.floor(hours / 24)} days`;
}
export async function post<T>(
  path: string,
  body: unknown,
  csrf?: string,
  headers?: Record<string, string>,
  timeoutMs?: number,
  signal: AbortSignal | undefined = timeoutMs
    ? AbortSignal.timeout(timeoutMs)
    : undefined,
): Promise<T> {
  const send = (token?: string) =>
    fetch(path, {
      method: "POST",
      ...(signal ? { signal } : {}),
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        ...(token ? { "x-csrf-token": token } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  let response = await send(csrf);
  let parsed: (T & {
    error?: string;
    longestWindowMs?: number;
    retryAfterSeconds?: number;
  }) | null = null;
  if (response.status === 403) {
    const refused = await readCsrfRefusal(response);
    if (refused.csrfRequired) {
      if (csrf) {
        const recovered = await recoverSessionCsrf(csrf);
        if (recovered.kind === "same-account") {
          response = await send(recovered.csrf);
          if (response.status === 403) {
            const again = await readCsrfRefusal(response);
            if (again.csrfRequired) {
              throw new CommunityRequestError(
                csrfRefusalMessage("unavailable"),
                403,
                "csrf_required",
              );
            }
            parsed = again.body as typeof parsed;
          }
        } else {
          throw new CommunityRequestError(
            csrfRefusalMessage(recovered.kind),
            403,
            "csrf_required",
          );
        }
      } else {
        throw new CommunityRequestError(
          csrfRefusalMessage("unavailable"),
          403,
          "csrf_required",
        );
      }
    } else {
      parsed = refused.body as typeof parsed;
    }
  }
  if (response.status === 401) {
    rejectAuthentication(response, path);
  }
  if (response.status === 403 && !parsed) {
    throw new CommunityRequestError("That didn’t work. Try again.", 403);
  }
  const value = (parsed ?? (await response.json())) as T & {
    error?: string;
    longestWindowMs?: number;
    retryAfterSeconds?: number;
  };
  if (!response.ok)
    // The server's code stays available to callers that retry on it.
    throw new CommunityRequestError(
      (value.error === "reward_window_too_long" && value.longestWindowMs
        ? `Entries can stay open for at most ${longest(value.longestWindowMs)}. Choose an earlier closing time.`
        : chainWaitCode(value.error)
          ? chainWaitWords().action
          : messages[value.error ?? ""]) ?? "That didn’t work. Try again.",
      response.status,
      value.error,
      value.retryAfterSeconds,
    );
  return value;
}
export async function putAudio(path: string, file: File, csrf: string) {
  const send = (token: string) =>
    fetch(path, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "audio/mpeg", "x-csrf-token": token },
      body: file,
    });
  let response = await send(csrf);
  let parsed: { error?: string } | null = null;
  if (response.status === 403) {
    const refused = await readCsrfRefusal(response);
    if (refused.csrfRequired) {
      const recovered = await recoverSessionCsrf(csrf);
      if (recovered.kind === "same-account") {
        response = await send(recovered.csrf);
        if (response.status === 403) {
          const again = await readCsrfRefusal(response);
          if (again.csrfRequired) {
            throw new CommunityRequestError(
              csrfRefusalMessage("unavailable"),
              403,
              "csrf_required",
            );
          }
          parsed = again.body as { error?: string } | null;
        }
      } else {
        throw new CommunityRequestError(
          csrfRefusalMessage(recovered.kind),
          403,
          "csrf_required",
        );
      }
    } else {
      parsed = refused.body as { error?: string } | null;
    }
  }
  if (response.status === 401) {
    rejectAuthentication(response, path);
  }
  if (response.status === 403 && !parsed) {
    throw new ShownError(
      "The upload didn’t finish. Continue with your saved recording.",
    );
  }
  const value = parsed ?? ((await response.json().catch(() => ({}))) as { error?: string });
  if (!response.ok)
    throw new ShownError(
      (chainWaitCode(value.error) ? chainWaitWords().action : messages[value.error ?? ""]) ??
        "The upload didn’t finish. Continue with your saved recording.",
    );
}
const WAITING_NETWORK_CONFIRMATION =
  "Still working. Your song is saved.";

const messages: Record<string, string> = {
  web2_safe_block_stale: WAITING_NETWORK_CONFIRMATION,
  web2_waiting_network_confirmation: WAITING_NETWORK_CONFIRMATION,
  study_account_changed:
    "You’re signed in to another account. Reload to continue.",
  karaoke_authorization_pending:
    "Still working. Try again in a moment.",
  karaoke_authorization_required: "Sign out, then sign in again to continue.",
  public_results_unavailable: "Not available here.",
  reward_program_busy: "Still working. Try again in a moment.",
  reward_unmatched_outgoing:
    "Check the unmatched payment first.",
  get reward_audit_catching_up() {
    return liveStatusLocale() === "ar" ? "كرّر تدقيق التحويلات الصادرة." : "Run Audit outgoing transfers again.";
  },
  reward_payout_account_busy:
    "The payout account has an unresolved payment. Check that payment first.",
  reward_payment_old_wallet_check: OLD_PAYMENT_MESSAGE,
  reward_payment_other_account:
    "This prize was just paid from another account. Wait a minute, then check the payment.",
  reward_payment_earlier_paid:
    "An earlier payment already paid this prize from another account. Cancel this one through your wallet.",
  reward_payment_search_failed:
    "Can’t check for earlier payments right now. Nothing was sent. Try again.",
  reward_pay_once_not_deployed: PAY_ONCE_MISSING_MESSAGE,
  reward_reserve_not_funded:
    "The verified payout reserve does not cover this payment yet.",
  reward_cost_matches_payment:
    "This transfer belongs to a payment. Reconcile the payment instead of recording a cost.",
  reward_cost_is_payment:
    "This transfer paid a prize that is still open here, so it can’t be recorded as a cost.",
  reward_cost_drawing_unfinished:
    "This transfer paid a prize. Wait until every drawing has ended, then try again.",
  megapot_drawing_pending: "The drawing isn’t finished.",
  megapot_collection_receipt_required:
    "Record the actual winnings collection transaction before crediting this win.",
  reward_window_unmeasured: "Still working. Try again in a minute.",
  reward_sources_not_qualified:
    "The reward source configuration has not been qualified.",
  study_history_expired: "This history has expired.",
  sponsor_exhausted:
    "Sponsored practice is paused.",
  gas_price_above_limit:
    "Fees are high. Your song is saved.",
  speech_budget_exhausted:
    "Practice is used up today. Try again tomorrow.",
  public_result_manifest_unavailable:
    "Still working. Try again in a moment.",
  account_activation_not_approved:
    "This wallet needs approval before you can join.",
  enrollment_not_active_yet:
    "Still working. Try again in a moment.",
  creator_service_unavailable:
    "Posting is unavailable right now. Your song is saved. Try again.",
  release_processing_unavailable:
    "Posting is unavailable right now. Your song is saved. Try again.",
  public_song_not_found: "This song is no longer here.",
  owner_publication_only: "Only the community owner can release songs here.",
  owner_authorization_outside_window:
    "Posting is paused. Your song is saved.",
  owner_authorization_unavailable:
    "Posting is unavailable right now. Your song is saved. Try again.",
  invalid_login_signature:
    "Couldn’t sign in. Try again.",
  expired_or_replayed_challenge:
    "Couldn’t sign in. Try again.",
  csrf_required: "This changed. Reload to continue.",
  creator_connection_expired: "Reopen your creator wallet to continue.",
  creator_activation_verification_required:
    "Reopen your saved creator wallet for a fresh check, then continue this release.",
  release_service_unavailable:
    "Posting is unavailable right now. Your song is saved. Try again.",
  upload_in_progress:
    "Still finishing the last upload. Try again in a few minutes.",
  publication_execution_profile_changed:
    "Posting is paused. Your song is saved.",
  submission_profile_changed:
    "Posting is paused. Your song is saved.",
};

const danceSwitchMessages: Record<string, string> = {
  dance_song_selection_forbidden:
    "Only the community controller can change Dance for this song.",
  dance_selection_binding_changed:
    "This changed. Reload to continue.",
  dance_private_session_changed:
    "This changed. Reload to continue.",
  dance_private_configuration_changed:
    "This changed. Reload to continue.",
  dance_song_not_found:
    "This published song could not be found.",
  dance_song_audio_changed:
    "This changed. Reload to continue.",
  dance_song_audio_unsupported:
    "Dance can’t use this song’s audio.",
  dance_private_v2_runtime_required:
    "Not available here.",
  feature_unavailable: "Dance is disabled in this community.",
  csrf_required: "This changed. Reload to continue.",
  session_required: "Sign in to continue.",
};

export interface DanceSongSwitchView {
  version: "pirate.dance-song-switch/1";
  communityId: string;
  postId: string;
  enabled: boolean;
}

export async function switchDanceForSong(
  postId: string,
  enabled: boolean,
  csrf: string,
): Promise<DanceSongSwitchView> {
  if (!/^0x[0-9a-f]{64}$/.test(postId))
    throw new CommunityRequestError(
      "Something went wrong.",
      400,
      "invalid_post_id",
    );
  const send = (token: string) =>
    fetch(`/api/dance/songs/${postId}/switch`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": token,
      },
      body: JSON.stringify({ enabled }),
    });
  let response = await send(csrf);
  let parsed: (Partial<DanceSongSwitchView> & { error?: string }) | null = null;
  if (response.status === 403) {
    const refused = await readCsrfRefusal(response);
    if (refused.csrfRequired) {
      const recovered = await recoverSessionCsrf(csrf);
      if (recovered.kind === "same-account") {
        response = await send(recovered.csrf);
        if (response.status === 403) {
          const again = await readCsrfRefusal(response);
          if (again.csrfRequired) {
            throw new CommunityRequestError(
              csrfRefusalMessage("unavailable"),
              403,
              "csrf_required",
            );
          }
          parsed = again.body as typeof parsed;
        }
      } else {
        throw new CommunityRequestError(
          csrfRefusalMessage(recovered.kind),
          403,
          "csrf_required",
        );
      }
    } else {
      parsed = refused.body as typeof parsed;
    }
  }
  if (response.status === 401) {
    void recheckSessionOn401();
    throw new CommunityRequestError(
      "Sign in to continue.",
      401,
      "session_required",
    );
  }
  if (response.status === 403 && !parsed) {
    throw new CommunityRequestError(
      "Only the community controller can change Dance for this song.",
      403,
    );
  }
  const value = (parsed ??
    (await response
      .json()
      .catch(() => ({})))) as Partial<DanceSongSwitchView> & { error?: string };
  if (!response.ok) {
    const code = typeof value.error === "string" ? value.error : undefined;
    throw new CommunityRequestError(
      (code ? danceSwitchMessages[code] : undefined) ??
        (response.status === 403
          ? "Only the community controller can change Dance for this song."
          : "Could not change Dance for this song. Please try again."),
      response.status,
      code,
    );
  }
  if (
    value.version !== "pirate.dance-song-switch/1" ||
    value.postId !== postId ||
    value.enabled !== enabled
  )
    throw new CommunityRequestError(
      "Could not confirm the change. Please try again.",
      502,
      "invalid_response",
    );
  return value as DanceSongSwitchView;
}

/** Required same-origin server projection. Absence is unavailable, never ready.
 * Upstream owns policy/limit selection; no wallet/author implies private access. */
export type {
  CommunityCapabilities,
  CommunityDanceCapability,
  CommunityDanceCapabilityV1,
  CommunityDanceCapabilityV2,
  CommunityDanceMediaCapability,
};
export function selectedDanceCapability(
  value: CommunityCapabilities | null,
  communityId: string,
): CommunityDanceCapability | null {
  const dance = value?.dance;
  if (value?.schema !== "pirate.community-capabilities/1" || !communityId || !dance ||
    dance.communityId !== communityId || dance.media?.version !== "pirate.community-media/1" ||
    dance.media.purpose !== "private-review" || dance.media.policyVersion !== "pirate.dance-private/1" ||
    !Number.isSafeInteger(dance.media.maximumBytes) || dance.media.maximumBytes <= 0)
    return null;
  // Historical V1 retains its original policy/identity. A mixed fresh profile
  // can never turn into that legacy path by omitting or changing its version.
  if (dance.version === "pirate.dance-capability/1")
    return !("captureProfile" in dance) ? dance : null;
  if (dance.version !== "pirate.dance-capability/2" || dance.captureProfile !== "private-v2" ||
    !/^0x[0-9a-f]{64}$/.test(communityId) ||
    Object.keys(dance).sort().join() !== "captureProfile,communityId,media,version" ||
    Object.keys(dance.media).sort().join() !== "maximumBytes,policyVersion,purpose,version")
    return null;
  // The selected lifetime owns a closed immutable projection, independently of
  // a transport caller retaining/mutating the original response object.
  return Object.freeze({ version: dance.version, communityId: dance.communityId,
    captureProfile: dance.captureProfile,
    media: Object.freeze({ version: dance.media.version, purpose: dance.media.purpose,
      policyVersion: dance.media.policyVersion, maximumBytes: dance.media.maximumBytes }),
  });
}

export interface DanceSessionIdentity {
  communityId: string;
  authorId: string;
  csrf: string;
}
/** Synchronous mask/notify precedes successor publication. These are session
 * correlation fields only; the reviewed producer resolves private accountId. */
export function createDanceSessionOwner() {
  let value: (DanceSessionIdentity & { generation: string }) | null = null;
  let generation = 0, changing = false, disposed = false;
  const listeners = new Set<() => void>();
  function update(next: DanceSessionIdentity | null): boolean {
    if (disposed || changing) return false;
    if (next && (!next.communityId || !next.authorId || !next.csrf)) {
      update(null);
      throw Error("dance_session_identity_required");
    }
    if ((!value && !next) || (value && next &&
      value.communityId === next.communityId &&
      value.authorId === next.authorId && value.csrf === next.csrf)) return false;
    changing = true;
    value = null;
    generation++;
    try {
      for (const notify of [...listeners]) {
        try { notify(); } catch { /* One listener cannot retain another owner. */ }
      }
      value = !disposed && next ? Object.freeze({ ...next, generation: String(generation) }) : null;
    } finally { changing = false; }
    return true;
  }
  return {
    current: () => value,
    subscribe(notify: () => void) {
      if (disposed) return () => {};
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    update,
    clear: () => update(null),
    dispose() { if (disposed) return; update(null); disposed = true; listeners.clear(); },
  };
}
