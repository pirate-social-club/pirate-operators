import { bytes32, exact, integer, object } from "../community/common.ts";

/** A queue message only says where to look next; it never carries a result.
 * `attempt` ties a quick re-check to the recording run that asked for it, so a
 * run started by anything else retires it instead of starting a second chain. */
export type RecognitionWake =
  | { kind: "reservation"; reservationId: string }
  | { kind: "recording"; recordingId: string; attempt?: number };

const identity = (value: unknown) => {
  if (typeof value !== "string" || value.length !== 66) throw new Error("invalid_recognition_wake");
  bytes32(value);
};
/** Reads one untrusted queue message. */
export function recognitionWake(value: unknown): RecognitionWake {
  const body = object(value);
  if (body.kind === "reservation") {
    exact(body, ["kind", "reservationId"]);
    identity(body.reservationId);
    return body as unknown as RecognitionWake;
  }
  const quick = body.attempt !== undefined;
  exact(body, ["kind", "recordingId", ...(quick ? ["attempt"] : [])]);
  if (body.kind !== "recording") throw new Error("invalid_recognition_wake");
  identity(body.recordingId);
  if (quick) integer(body.attempt, 1, Number.MAX_SAFE_INTEGER);
  return body as unknown as RecognitionWake;
}

/** Seconds until a run is tried again when a community merely did not answer in
 * time. `attempts` counts deliveries of this message, starting at one. The queue
 * delivers a message four times and then drops it. A longer outage loses nothing:
 * a message only wakes work that is stored, and the minute cron sends new ones:
 * at most 20 songs each time, the one at the gate first, and a song that waits
 * for its next lookup only once that is due. */
export function hostTimeoutRetryDelay(attempts: number): number {
  return attempts === 1 ? 5 : attempts === 2 ? 15 : 60;
}

/** Every Console lookup is charged to a finite allowance, so one recording gets
 * this many quick runs in its lifetime and then waits for the minute cron. */
const QUICK_RUNS = 18;
/** Seconds until a recording that has made `attempt` runs is looked at again,
 * or null when the minute cron should decide. */
export function quickCheckDelay(attempt: number): number | null {
  if (attempt > QUICK_RUNS) return null;
  return attempt <= 6 ? 5 : 10;
}
