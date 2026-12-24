/** Host liveness is measured by the service. Playback and storage activity
 * cannot extend the capture window. Older publishers have no heartbeat. */
export const LIVE_SILENCE_MS = 10_000;
export const LIVE_GRACE_MS = 30_000;

export interface HostCapture {
  readonly id: string;
  readonly lastAtMs: number;
  readonly failedAtMs?: number;
  readonly continuation?: LiveContinuation;
  /** What the host page said last. A new capture starts with the sound on. */
  readonly micOff?: boolean;
}

export interface LiveContinuation {
  readonly revision: number;
  readonly source: number;
  readonly firstSequence: number;
  readonly offset: number;
  readonly suffix: string;
}

export function interruptionAt(capture: HostCapture) {
  return Math.min(capture.lastAtMs + LIVE_SILENCE_MS, capture.failedAtMs ?? Infinity);
}

export function captureExpired(capture: HostCapture, now: number) {
  return now >= interruptionAt(capture) + LIVE_GRACE_MS;
}

/** Only the two scalar fields emitted by the Live muxer can enter an HLS line. */
export function segmentTiming(value: string) {
  const fields = /^([0-9]{1,3}(?:\.[0-9]{1,12})?),(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/.exec(value);
  if (!fields || fields[0] !== value || !(Number(fields[1]) > 0) || Number(fields[1]) > 60) return null;
  const at = Date.parse(fields[2]);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== fields[2]) return null;
  return { duration: fields[1], date: fields[2] };
}
