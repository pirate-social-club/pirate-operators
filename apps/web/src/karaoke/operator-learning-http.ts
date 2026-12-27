import { memberFetch, publicService } from "../live/member-service.ts";
import { practiceReadSignal } from "../live/practice-read.ts";
import { chainWaitCode, chainWaitWords } from "../live/chain-wait.ts";
import { accountRestrictedSentence, isAccountRestricted, setAccountRestricted } from "../live/account-restricted.ts";
import { ShownError } from "../ui/readable-error.ts";
import { songGoneWords } from "../study/closed-lesson.ts";
/** Owned same-origin operator transport. No central API, auth or persona port. */
export interface LearningRequestEvidence {
  readonly stage: "before_dispatch" | "endpoint_refusal" | "response_uncertain";
  readonly path: string;
  readonly method: "GET" | "POST";
  readonly endpointStatus?: number;
}
/** Producer trace at 1ff2d5e: these auth/Origin/CSRF failures are returned
 * before karaokeTicket runs. Its reservation catch maps ANY exception to409,
 * and authorization may also fail after reservation, so no409 code is proof.
 * A future refusal protocol needs separate reviewed producer evidence.
 */
export function ticketRefusedBeforeReservation(
  status: number,
  code: string,
): boolean {
  return (
    (status === 401 && code === "session_required") ||
    (status === 403 &&
      [
        "wrong_host",
        "wrong_origin",
        "cross_site_write",
        "csrf_required",
      ].includes(code))
  );
}
export class LearningServiceError extends ShownError {
  readonly status: number;
  readonly code: string;
  readonly evidence?: Readonly<LearningRequestEvidence>;
  constructor(
    status: number,
    code: string,
    message: string,
    evidence?: LearningRequestEvidence,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.evidence = evidence ? Object.freeze({ ...evidence }) : undefined;
  }
}
/** Presentation denial is independent from whether an earlier write committed. */
export function isLearningAuthorityLoss(error: unknown): boolean {
  const value = error as {
    status?: number;
    code?: string;
    evidence?: { endpointStatus?: number };
  } | null;
  return (
    !!value &&
    (value.status === 401 ||
      value.status === 403 ||
      value.code === "study_account_changed" ||
      value.evidence?.endpointStatus === 401 ||
      value.evidence?.endpointStatus === 403)
  );
}
export function learningAuthorityMessage(error: unknown): string {
  if ((error as { code?: string } | null)?.code === "account_blocked" || isAccountRestricted())
    return accountRestrictedSentence();
  return (error as { code?: string } | null)?.code === "study_account_changed"
    ? "This changed. Reload to continue."
    : "You were signed out. Sign in again.";
}
export async function learningRequest<T>(
  path: string,
  options: {
    account: string;
    csrf: string;
    body?: unknown;
    signal?: AbortSignal;
    /** A page's own first read, sent without asking for the session around it. */
    opening?: boolean;
  },
): Promise<T> {
  if (!path.startsWith("/api/") || path.startsWith("//"))
    throw new Error("Learning requires the community's own service.");
  const method = options.body === undefined ? "GET" : "POST";
  const signal = method === "GET" ? practiceReadSignal(options.signal) : options.signal;
  const uncertain = (
    error: unknown,
    stage: LearningRequestEvidence["stage"],
    endpointStatus?: number,
  ) =>
    new LearningServiceError(
      error instanceof LearningServiceError ? error.status : 503,
      error instanceof LearningServiceError
        ? error.code
        : "learning_response_uncertain",
      error instanceof LearningServiceError
        ? error.message
        : "Couldn’t confirm it. Check before you try again.",
      {
        stage,
        path,
        method,
        ...(endpointStatus === undefined ? {} : { endpointStatus }),
      },
    );
  async function requireCurrentAccount() {
    const response = await memberFetch("/api/session", {
      credentials: "same-origin",
      cache: "no-store",
      signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok)
      throw new LearningServiceError(
        response.status,
        "learning_session_unavailable",
        response.status === 401 || response.status === 403
          ? "You were signed out. Sign in again."
          : "That didn’t work. Try again.",
      );
    const session = (await response.json()) as { mossAddress?: string; blocked?: boolean; csrf?: string } | null;
    if (session?.blocked === true) {
      setAccountRestricted(true);
      throw new LearningServiceError(403, "account_blocked", accountRestrictedSentence());
    }
    if (session?.mossAddress?.toLowerCase() !== options.account.toLowerCase() || (publicService && session?.csrf !== options.csrf))
      throw new LearningServiceError(
        401,
        "study_account_changed",
        "This changed. Reload to continue.",
      );
  }
  // Existing MOSS session, never central auth. The post-read check prevents a
  // response from another account being installed after a cross-tab sign-in.
  // The server still owns authorization; this is a presentation lifetime fence.
  // The first read of a page needs neither: the page was opened for the account
  // the app has just read, and the server refuses a changed one by itself.
  const opening = options.opening === true && method === "GET";
  try {
    if (!opening) await requireCurrentAccount();
  } catch (error) {
    throw uncertain(error, "before_dispatch");
  }
  let response: Response | undefined;
  let value: T & { error?: unknown };
  try {
    response = await memberFetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      signal,
      headers: {
        accept: "application/json",
        ...(publicService && path.startsWith("/api/public/") ? {} : {
          "x-study-account": options.account, ...(publicService && { "x-csrf-token": options.csrf }),
        }),
        ...(options.body === undefined
          ? {}
          : {
              "content-type": "application/json",
              "x-csrf-token": options.csrf,
            }),
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    });
    // Headers establish presentation authority loss immediately. They do NOT
    // establish a pre-reservation refusal: keep the original write uncertain.
    // Never decode an auth-denied body (including malformed/empty/held bodies).
    if (response.status === 401 || response.status === 403)
      throw new LearningServiceError(
        response.status,
        "learning_authority_lost",
        "You were signed out. Sign in again.",
      );
    value = await response.json();
  } catch (error) {
    // Dispatch may already have committed even if the body or transport failed.
    throw uncertain(error, "response_uncertain", response?.status);
  }
  if (!response) throw uncertain(undefined, "response_uncertain");
  if (!response.ok) {
    const code =
      value && typeof value.error === "string"
        ? value.error
        : "learning_unavailable";
    const message =
      response.status === 401
        ? "Sign in to continue."
        : code === "karaoke_authorization_pending"
          ? "Still working. Try again in a moment."
          : code === "study_account_changed"
            ? "This changed. Reload to continue."
            : code === "speech_budget_exhausted" ||
                code === "speech_member_daily_limit_reached"
              ? "Practice is used up today. Try again tomorrow."
              : code === "sponsor_exhausted"
                ? "Sponsored practice is paused."
                : code === "public_song_not_found"
                  ? songGoneWords().title
                  : chainWaitCode(code)
                    ? chainWaitWords().action
                    : "That didn’t work. Try again.";
    throw new LearningServiceError(response.status, code, message, {
      stage:
        method === "POST" &&
        path === "/api/karaoke/tickets" &&
        ticketRefusedBeforeReservation(response.status, code)
          ? "endpoint_refusal"
          : "response_uncertain",
      path,
      method,
      endpointStatus: response.status,
    });
  }
  try {
    if (!opening) await requireCurrentAccount();
  } catch (error) {
    // A successful endpoint response followed by a 401/409 session check is
    // post-dispatch uncertainty, never evidence that the endpoint refused work.
    throw uncertain(error, "response_uncertain", response.status);
  }
  return value as T;
}
