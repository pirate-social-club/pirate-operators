// Pure paired-session countdown helpers driven by the proxy's
// X-Pirate-Session-Remaining-Seconds header. Anchoring on a monotonic clock
// avoids browser/server wall-clock skew and requires no extra network polling.

export const SESSION_REMAINING_HEADER = "X-Pirate-Session-Remaining-Seconds";
export const SESSION_WARNING_THRESHOLD_SECONDS = 300;

export interface SessionCountdownAnchor {
  remainingSeconds: number;
  capturedAtMs: number;
}

export function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export function parseSessionRemainingSeconds(value: string | null | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function createSessionAnchor(
  remainingSeconds: number,
  nowMs: number = monotonicNow(),
): SessionCountdownAnchor {
  return {
    remainingSeconds: Math.max(0, Math.floor(remainingSeconds)),
    capturedAtMs: nowMs,
  };
}

export function remainingSessionSeconds(
  anchor: SessionCountdownAnchor,
  nowMs: number = monotonicNow(),
): number {
  const elapsedSeconds = Math.floor(Math.max(0, nowMs - anchor.capturedAtMs) / 1000);
  return Math.max(0, anchor.remainingSeconds - elapsedSeconds);
}

export function formatSessionRemaining(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  if (clamped < 60) return `${clamped}s`;
  const minutes = Math.floor(clamped / 60);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${String(hours % 24).padStart(2, "0")}h`;
  if (hours > 0) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  const secs = clamped % 60;
  return `${minutes}m ${String(secs).padStart(2, "0")}s`;
}

export function isSessionWarning(seconds: number): boolean {
  return seconds <= SESSION_WARNING_THRESHOLD_SECONDS;
}

export function shouldExpireSessionLocally(input: {
  remainingSeconds: number | undefined;
  busy: boolean;
  alreadyEnded: boolean;
}): boolean {
  if (input.alreadyEnded || input.busy || input.remainingSeconds === undefined) return false;
  return input.remainingSeconds <= 0;
}
