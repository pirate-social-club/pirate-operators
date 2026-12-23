// Allowlisted failure events for recognition queue runs and reservation
// requests. Every field is built from a fixed vocabulary or a validated
// identifier, so request bodies, headers, provider identifiers, credentials
// and raw exception text cannot reach the log.
import { CommunityError } from "../community/common.ts";
import { failedStage } from "../moderation/failure-stage.ts";
import type { RecognitionAction } from "./authorization.ts";
import type { CanonicalAction } from "./canonical-protocol.ts";

export const recognitionFailureStages = [
  // Either entry point.
  "configuration", "installation",
  // Queue batch validation, before any message is attributed.
  "wake_validation",
  // Queue run of a reservation.
  "reservation_load", "journal_begin", "identification", "sample_read", "freshness", "authorization",
  "final_freshness", "authorization_window", "dispatch_prepare", "journal_dispatch", "handoff_window", "journal_release", "dispatch", "response_body", "receipt_persistence",
  "journal_recovery", "disposition", "ready_refresh",
  // Scheduled look at how long the catalog has been held.
  "gate_watch",
  // Queue run of a recording.
  "recording_run", "preflight",
  // Reservation requests.
  "request_authorization", "intent_read", "reservation_write", "reservation_read",
  "posting_verify", "publication_verify", "cancellation_verify", "receipt_signing", "receipt_fence",
  "unattributed",
] as const;
export type RecognitionFailureStage = (typeof recognitionFailureStages)[number];
const stages = new Set<string>(recognitionFailureStages);
const ID = /^0x[0-9a-f]{64}$/;
const CODE = /^[a-z0-9_]{1,64}$/;
const actions = new Set<string>(["intent_reserve", "intent_status", "intent_bind", "intent_commit", "intent_cancel"]);

export interface RecognitionFailureEvent {
  event: "recognition_queue_failure" | "recognition_request_failure";
  kind?: "reservation" | "recording";
  action?: RecognitionAction;
  reservationId?: string;
  operationId?: string;
  recordingId?: string;
  stage: RecognitionFailureStage;
  elapsedMs: number;
  code: string;
  /** HTTP status of a non-2xx reply from another service, when the error came from one. */
  upstreamStatus?: number;
}
export type RecognitionFailureSink = (event: RecognitionFailureEvent) => void;

export interface RecognitionEnrollmentTimingEvent {
  event: "recognition_enrollment_timing";
  recordingId: string;
  attempt: number;
  effect: "upload" | "verify";
  outcome: "ready" | "progress" | "waiting" | "failed" | "error";
  elapsedMs: number;
  leaseMs: number;
  leaseHeadroomMs: number;
  configReads: number;
  configReadMs: number;
  hostCalls: number;
  hostCallMs: number;
  stages: {
    lookupMs: number;
    audioMs: number;
    preflightMs: number;
    freshAuthorityMs: number;
    providerMs: number;
  };
  code?: string;
}
export type RecognitionTimingSink = (
  event: RecognitionEnrollmentTimingEvent,
) => void;

export interface RecognitionReservationTimingEvent {
  event: "recognition_reservation_timing";
  action: RecognitionAction;
  reservationId?: string;
  outcome: "ok" | "error";
  status: number;
  elapsedMs: number;
  configReads: number;
  configReadMs: number;
  hostCalls: number;
  hostCallMs: number;
  stages: {
    authMs: number;
    intentMs: number;
    verifyMs: number;
    preWriteMs: number;
    writeMs: number;
    signMs: number;
    fenceMs: number;
  };
  code?: string;
}
export type RecognitionReservationTimingSink = (
  event: RecognitionReservationTimingEvent,
) => void;

interface FailureContext { stage?: RecognitionFailureStage; reservationId?: string; operationId?: string }
const contexts = new WeakMap<object, FailureContext>();
/** Attach the caller's coarse stage and identifiers to a thrown error without
 * changing it. A stage marked deeper in the call (atStage) takes precedence. */
export function noteRecognitionFailure(error: unknown, context: FailureContext) {
  if (typeof error === "object" && error !== null && !contexts.has(error)) contexts.set(error, context);
}

const upstreamStatuses = new WeakMap<object, number>();
/** Attach the HTTP status of the non-2xx reply that caused this error, without
 * changing the error. Only an integer status from 100 to 599 is kept. */
export function withUpstreamStatus<T extends object>(error: T, status: number): T {
  if (Number.isInteger(status) && status >= 100 && status <= 599 && !upstreamStatuses.has(error)) upstreamStatuses.set(error, status);
  return error;
}

/** One question to a community that got no complete answer within its limit. */
export interface RecognitionHostTimeoutEvent {
  event: "recognition_host_timeout";
  action: CanonicalAction;
  attempt: number;
  /** The same question is asked again at once, with a new signature. */
  repeated: boolean;
  waitedMs: number;
  limitMs: number;
}
/** One JSON line with a fixed vocabulary, so no address or content can be in it. */
export const logRecognitionHostTimeout = (event: RecognitionHostTimeoutEvent) => {
  console.error(JSON.stringify(event));
};
const hostTimeouts = new WeakSet<object>();
/** Marks an error as nothing but a community that did not answer in time. */
export function markHostTimeout(error: unknown) {
  if (typeof error === "object" && error !== null) hostTimeouts.add(error);
  return error;
}
export const isHostTimeout = (error: unknown) =>
  typeof error === "object" && error !== null && hostTimeouts.has(error);

/** Bounded code: a CommunityError code, a deadline or cancellation, or "unexpected". */
export function recognitionFailureCode(error: unknown): string {
  if (error instanceof CommunityError && CODE.test(error.code)) return error.code;
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name === "TimeoutError") return "deadline_exceeded";
  if (name === "AbortError") return "aborted";
  return "unexpected";
}

export function recognitionFailureEvent(
  base: {
    event: RecognitionFailureEvent["event"]; kind?: RecognitionFailureEvent["kind"]; action?: string;
    reservationId?: string; operationId?: string; recordingId?: string; stage?: RecognitionFailureStage;
  },
  error: unknown,
  elapsedMs: number,
): RecognitionFailureEvent {
  const context = typeof error === "object" && error !== null ? contexts.get(error) : undefined;
  const marked = failedStage(error) ?? context?.stage ?? base.stage;
  const event: RecognitionFailureEvent = {
    event: base.event === "recognition_request_failure" ? "recognition_request_failure" : "recognition_queue_failure",
    stage: marked && stages.has(marked) ? (marked as RecognitionFailureStage) : "unattributed",
    elapsedMs: Number.isFinite(elapsedMs) ? Math.min(Math.max(Math.trunc(elapsedMs), 0), 86_400_000) : 0,
    code: recognitionFailureCode(error),
  };
  if (base.kind === "reservation" || base.kind === "recording") event.kind = base.kind;
  if (base.action && actions.has(base.action)) event.action = base.action as RecognitionAction;
  const reservationId = context?.reservationId ?? base.reservationId, operationId = context?.operationId ?? base.operationId;
  if (reservationId && ID.test(reservationId)) event.reservationId = reservationId;
  if (operationId && ID.test(operationId)) event.operationId = operationId;
  if (base.recordingId && ID.test(base.recordingId)) event.recordingId = base.recordingId;
  const upstream = typeof error === "object" && error !== null ? upstreamStatuses.get(error) : undefined;
  if (upstream !== undefined) event.upstreamStatus = upstream;
  return event;
}

/** Default sink: one JSON line on the Worker's error log. */
export const logRecognitionFailure: RecognitionFailureSink = (event) => {
  console.error(JSON.stringify(event));
};
/** Diagnostics never change the caller's response or queue outcome. */
export function reportRecognitionFailure(sink: RecognitionFailureSink | undefined, event: () => RecognitionFailureEvent) {
  try {
    (sink ?? logRecognitionFailure)(event());
  } catch {
    // A failing sink must not turn a retry into a crash.
  }
}

const clampDuration = (value: number) =>
  Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value), 0), 86_400_000) : 0;
const clampSignedDuration = (value: number) =>
  Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value), -86_400_000), 86_400_000) : 0;
const clampCount = (value: number) =>
  Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value), 0), 10_000) : 0;

export function recognitionEnrollmentTimingEvent(input: {
  recordingId: string;
  attempt: number;
  effect: "upload" | "verify";
  outcome: RecognitionEnrollmentTimingEvent["outcome"];
  elapsedMs: number;
  leaseMs: number;
  leaseHeadroomMs: number;
  configReads: number;
  configReadMs: number;
  hostCalls: number;
  hostCallMs: number;
  stages: RecognitionEnrollmentTimingEvent["stages"];
  error?: unknown;
}): RecognitionEnrollmentTimingEvent {
  const event: RecognitionEnrollmentTimingEvent = {
    event: "recognition_enrollment_timing",
    recordingId: ID.test(input.recordingId) ? input.recordingId : "0x" + "0".repeat(64),
    attempt: clampCount(input.attempt),
    effect: input.effect === "verify" ? "verify" : "upload",
    outcome: input.outcome,
    elapsedMs: clampDuration(input.elapsedMs),
    leaseMs: clampDuration(input.leaseMs),
    leaseHeadroomMs: clampSignedDuration(input.leaseHeadroomMs),
    configReads: clampCount(input.configReads),
    configReadMs: clampDuration(input.configReadMs),
    hostCalls: clampCount(input.hostCalls),
    hostCallMs: clampDuration(input.hostCallMs),
    stages: {
      lookupMs: clampDuration(input.stages.lookupMs),
      audioMs: clampDuration(input.stages.audioMs),
      preflightMs: clampDuration(input.stages.preflightMs),
      freshAuthorityMs: clampDuration(input.stages.freshAuthorityMs),
      providerMs: clampDuration(input.stages.providerMs),
    },
  };
  if (input.error !== undefined) event.code = recognitionFailureCode(input.error);
  return event;
}

export const logRecognitionTiming: RecognitionTimingSink = (event) => {
  console.info(JSON.stringify(event));
};

export function reportRecognitionTiming(
  sink: RecognitionTimingSink | undefined,
  event: () => RecognitionEnrollmentTimingEvent,
) {
  try {
    (sink ?? logRecognitionTiming)(event());
  } catch {
    // A failing sink must not turn an attempt into a failure.
  }
}

export function recognitionReservationTimingEvent(input: {
  action: RecognitionAction;
  reservationId?: string;
  outcome: "ok" | "error";
  status: number;
  elapsedMs: number;
  configReads: number;
  configReadMs: number;
  hostCalls: number;
  hostCallMs: number;
  stages: RecognitionReservationTimingEvent["stages"];
  error?: unknown;
}): RecognitionReservationTimingEvent {
  const event: RecognitionReservationTimingEvent = {
    event: "recognition_reservation_timing",
    action: actions.has(input.action) ? input.action : "intent_status",
    outcome: input.outcome === "ok" ? "ok" : "error",
    status: Number.isInteger(input.status) && input.status >= 100 && input.status <= 599 ? input.status : 503,
    elapsedMs: clampDuration(input.elapsedMs),
    configReads: clampCount(input.configReads),
    configReadMs: clampDuration(input.configReadMs),
    hostCalls: clampCount(input.hostCalls),
    hostCallMs: clampDuration(input.hostCallMs),
    stages: {
      authMs: clampDuration(input.stages.authMs),
      intentMs: clampDuration(input.stages.intentMs),
      verifyMs: clampDuration(input.stages.verifyMs),
      preWriteMs: clampDuration(input.stages.preWriteMs),
      writeMs: clampDuration(input.stages.writeMs),
      signMs: clampDuration(input.stages.signMs),
      fenceMs: clampDuration(input.stages.fenceMs),
    },
  };
  if (input.reservationId && ID.test(input.reservationId)) event.reservationId = input.reservationId;
  if (input.error !== undefined) event.code = recognitionFailureCode(input.error);
  return event;
}

export const logRecognitionReservationTiming: RecognitionReservationTimingSink = (event) => {
  console.info(JSON.stringify(event));
};

export function reportRecognitionReservationTiming(
  sink: RecognitionReservationTimingSink | undefined,
  event: () => RecognitionReservationTimingEvent,
) {
  try {
    (sink ?? logRecognitionReservationTiming)(event());
  } catch {
    // A failing sink must not turn a request into a failure.
  }
}
