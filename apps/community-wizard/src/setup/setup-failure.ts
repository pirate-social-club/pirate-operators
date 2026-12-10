// Pure failure, polling, and saved-install recovery helpers shared between the
// Wizard UI and unit tests so recovery decisions remain directly testable
// without Solid JSX compilation.

export const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,80}$/;

export function safeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_CODE.test(value)
    ? value
    : undefined;
}

export function safeStoppedDetail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 320 || /[\r\n]/.test(trimmed))
    return undefined;
  return trimmed;
}

export interface StoppedFailureBase {
  kind: "stopped";
  message: string;
  code?: string;
  detail?: string;
}

/** Converts a thrown step error into a stopped-screen failure while keeping
 * only validated snake-case error codes and safe runner-sourced messages. */
export function stoppedFailureFromError(error: unknown): StoppedFailureBase {
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : "This step did not complete.";
  const fromRunner =
    error !== null &&
    typeof error === "object" &&
    typeof (error as { status?: unknown }).status === "number";
  const code = fromRunner
    ? safeErrorCode((error as { code?: unknown }).code)
    : undefined;
  const detail = fromRunner ? safeStoppedDetail(message) : undefined;
  return {
    kind: "stopped",
    message,
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

export interface StoppedStatusPresentation {
  title: string;
  line: string;
  detail?: string;
  code?: string;
}

/** Projects stopped-screen props into safe display strings for StatusPage. */
export function stoppedStatusPresentation(input: {
  detail?: string;
  code?: string;
}): StoppedStatusPresentation {
  const code = safeErrorCode(input.code);
  const detail = safeStoppedDetail(input.detail);
  return {
    title: "Setup stopped",
    line: "Your progress is saved.",
    ...(detail ? { detail } : {}),
    ...(code ? { code } : {}),
  };
}

/** Read-only state polling runs while the server is busy or while setup is
 * stopped, so external completion reconciles directly to the live page without
 * polling across ended sessions, lost connections, or active requests. */
export function shouldPollWeb2State(input: {
  viewBusy: boolean;
  localBusy: boolean;
  failureKind?: "stopped" | "connection-lost" | "session-ended" | "approval";
}): boolean {
  if (input.localBusy) return false;
  if (input.failureKind === "stopped") return true;
  return Boolean(input.viewBusy && !input.failureKind);
}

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
