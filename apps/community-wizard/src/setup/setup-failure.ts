// Pure failure, polling, and saved-install recovery helpers shared between the
// Wizard UI and unit tests so recovery decisions remain directly testable
// without Solid JSX compilation.

export const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,80}$/;

export function safeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_CODE.test(value)
    ? value
    : undefined;
}

export interface StoppedFailureBase {
  kind: "stopped";
  message: string;
  code?: string;
}

/** Converts a thrown step error into a stopped-screen failure while keeping
 * only validated snake-case runner error codes. */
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
  return {
    kind: "stopped",
    message,
    ...(code ? { code } : {}),
  };
}

export interface StoppedStatusPresentation {
  title: string;
  line: string;
  code?: string;
}

/** Projects stopped-screen props into terse display strings for StatusPage. */
export function stoppedStatusPresentation(input: {
  code?: string;
}): StoppedStatusPresentation {
  const code = safeErrorCode(input.code);
  return {
    title: "Setup stopped",
    line: "Your progress is saved.",
    ...(code ? { code } : {}),
  };
}

/** Read-only state polling runs while the server is busy (when not failed), or
 * while setup is stopped on a saved-install recovery (so external completion
 * reconciles directly to the live page). Every other stopped screen stays
 * quiet with zero background requests. */
export function shouldPollWeb2State(input: {
  viewBusy: boolean;
  localBusy: boolean;
  failureKind?: "stopped" | "connection-lost" | "session-ended" | "approval";
  savedInstallStopped?: boolean;
}): boolean {
  if (input.localBusy) return false;
  if (input.failureKind === "stopped") return Boolean(input.savedInstallStopped);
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
