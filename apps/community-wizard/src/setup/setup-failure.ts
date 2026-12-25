// Pure failure, polling, and saved-install recovery helpers shared between the
// Wizard UI and unit tests so recovery decisions remain directly testable
// without Solid JSX compilation.

export const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,80}$/;
export const ACTIVATION_OBSERVE_MS = 5_000;
export const ACTIVATION_SAFE_BLOCK_BUDGET_MS = 15 * 60 * 1_000;

/** Typed marker for fetch/reader.read() transport failures thrown by web2-api.ts.
 * Preserves HTTP status when non-OK headers arrived before an interrupted body so
 * 401 still triggers session-ended before transient retry at web2-wizard.tsx:312. */
export class Web2TransportError extends Error {
  readonly web2Transport = true as const;
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "Web2TransportError";
    if (status !== undefined) this.status = status;
  }
}

export function isWeb2TransportError(error: unknown): error is Web2TransportError {
  return error instanceof Web2TransportError;
}

function httpStatus(error: unknown): unknown {
  return error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
}

export function isWeb2SessionEnded(error: unknown): boolean {
  const status = httpStatus(error);
  if (status === 401) return true;
  if (status !== 403 || !(error instanceof Error) || ("code" in error && error.code !== undefined))
    return false;
  // The pairing proxy and the Wizard's CSRF guard use these uncoded replies.
  return error.message === "operator_authorization_required" ||
    error.message === "Setup session expired. Reload the page.";
}

export function safeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_CODE.test(value)
    ? value
    : undefined;
}

function safeStoppedDetail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 320 && !/[\r\n]/.test(trimmed) ? trimmed : undefined;
}

export function isActivationPendingError(error: unknown): boolean {
  if (httpStatus(error) !== 503) return false;
  const code = (error as { code?: unknown }).code;
  return code === "web2_activation_transaction_pending" || code === "web2_activation_safe_block_pending";
}

export function isStaleSafeObserveError(error: unknown): boolean {
  if (httpStatus(error) !== 503) return false;
  const candidate = error as { code?: unknown; cause?: unknown };
  if (
    candidate.code === "web2_safe_block_stale" ||
    candidate.code === "web2_waiting_network_confirmation"
  )
    return true;
  const cause = candidate.cause;
  return Boolean(
    cause &&
      typeof cause === "object" &&
      (cause as { reason?: unknown }).reason === "safe_block_stale",
  );
}

/** A check before Connect wallet that names its own fault. It stops setup with
 * that reason. Any other failure there means the signing window is unavailable. */
export function stopsBeforeWallet(error: unknown): boolean {
  const code = safeErrorCode((error as { code?: unknown } | null)?.code);
  if (httpStatus(error) === 409)
    return code === "unregistered_state_writer" || Boolean(code?.startsWith("web2_activation_"));
  return httpStatus(error) === 503 && code === "web2_state_writer_check_unavailable";
}

/** The service answered that it cannot say now. A read may simply ask again. */
export function isTemporaryReadFailure(error: unknown): boolean {
  return httpStatus(error) === 503 && !isWeb2TransportError(error);
}

/** Expected chain lag leaves the bounded observation's outage budget intact. */
export function classifyObserveFailure(input: {
  key: string;
  error: unknown;
  temporaryCount: number;
  temporaryLimit: number;
}): { tolerate: boolean; nextTemporaryCount: number } {
  const { key, error, temporaryCount, temporaryLimit } = input;
  if (isWeb2TransportError(error)) {
    const nextTemporaryCount = temporaryCount + 1;
    // Restrict transport-loss retry (including cut 503 bodies) strictly to audited
    // observation keys safe to repeat on the polling cadence.
    const transportAllowed = key === "register-host" || key === "install-observe";
    return {
      tolerate: transportAllowed && nextTemporaryCount <= temporaryLimit,
      nextTemporaryCount,
    };
  }
  if (
    (key === "activation-reconcile" && isActivationPendingError(error)) ||
    isStaleSafeObserveError(error)
  ) {
    return { tolerate: true, nextTemporaryCount: temporaryCount };
  }
  const nextTemporaryCount = temporaryCount + 1;
  return {
    tolerate: httpStatus(error) === 503 && nextTemporaryCount <= temporaryLimit,
    nextTemporaryCount,
  };
}

export interface StoppedFailureBase {
  kind: "stopped";
  message: string;
  code?: string;
  detail?: string;
}

/** Converts a thrown step error into a stopped-screen failure while keeping
 * only validated runner error codes and bounded correction text. */
export function stoppedFailureFromError(error: unknown): StoppedFailureBase {
  const fromRunner = typeof httpStatus(error) === "number";
  const code = fromRunner
    ? safeErrorCode((error as { code?: unknown }).code)
    : undefined;
  const correction = fromRunner && error instanceof Error ? safeStoppedDetail(error.message) : undefined;
  // The saved-install screen uses its own short message below.
  const detail = code === "web2_installation_start_timeout" ? undefined : correction;
  return {
    kind: "stopped",
    message: correction ?? "This step did not complete.",
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

export interface StoppedStatusPresentation {
  title: string;
  line: string;
  code?: string;
  detail?: string;
}

/** Shown when the runner's own text is missing or too long for the page. */
const STOPPED_MESSAGES: Record<string, string> = {
  web2_installation_start_timeout: "Your community didn’t answer in time. Wait a moment, then try again.",
};

/** Projects stopped-screen props into terse display strings for StatusPage. The
 * page shows the detail. The code only marks the page for tests and support. */
export function stoppedStatusPresentation(input: {
  code?: string;
  detail?: string;
}): StoppedStatusPresentation {
  const code = safeErrorCode(input.code);
  const detail =
    safeStoppedDetail(input.detail) ??
    (code ? (STOPPED_MESSAGES[code] ?? "This step did not complete.") : undefined);
  return {
    title: "Setup stopped",
    line: "Your progress is saved.",
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** Read-only state polling runs while the server is busy (when not failed),
 * while setup is stopped on a saved-install recovery (so external completion
 * reconciles directly to the live page), or while a storage action stopped
 * with the server still busy (so polling clears viewBusy once it finishes).
 * Every other stopped screen stays quiet with zero background requests. */
export function shouldPollWeb2State(input: {
  viewBusy: boolean;
  localBusy: boolean;
  failureKind?: "stopped" | "connection-lost" | "session-ended" | "approval";
  savedInstallStopped?: boolean;
  storageBusyStopped?: boolean;
}): boolean {
  if (input.localBusy) return false;
  if (input.failureKind === "stopped")
    return Boolean(input.savedInstallStopped || (input.viewBusy && input.storageBusyStopped));
  return Boolean(input.viewBusy && !input.failureKind);
}

/** How often the page checks an approval that another tab can give, or renews an expired one. */
export const PUBLISHING_DELIVERY_POLL_MS = 15_000;
/** How often it looks for the operator's registration step (hosted Worker). */
export const OPERATOR_STEP_POLL_MS = 3_000;
/** How often it looks for local server publishing-delivery state. */
export const PUBLISHING_GAP_POLL_MS = 1_000;
/** A little more than the minute for which the server keeps its last read. */
export const POSTING_WALLET_POLL_MS = 62_000;

/** True when an approved install plan is durably saved and its apply has not
 * yet been confirmed running, so Try again can observe once and finish the
 * same approved plan without another wallet signature or transaction. */
export function isRecoverableSavedInstallView(view: {
  installationApproved?: boolean;
  installationUnconfirmed?: boolean;
  installPlan?: { planId: string; planDigest: string } | null;
  observation?: { state: string } | null;
}): boolean {
  return Boolean(
    view.installationApproved &&
      view.installationUnconfirmed &&
      view.installPlan &&
      view.observation?.state !== "running",
  );
}
