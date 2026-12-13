/** Host liveness is measured by the service. Playback and storage activity
 * cannot extend the capture window. Older publishers have no heartbeat. */
export const LIVE_SILENCE_MS = 10_000;
export const LIVE_GRACE_MS = 30_000;

export interface HostCapture {
  readonly id: string;
  readonly lastAtMs: number;
  readonly failedAtMs?: number;
}

export function interruptionAt(capture: HostCapture) {
  return Math.min(capture.lastAtMs + LIVE_SILENCE_MS, capture.failedAtMs ?? Infinity);
}

export function captureExpired(capture: HostCapture, now: number) {
  return now >= interruptionAt(capture) + LIVE_GRACE_MS;
}
