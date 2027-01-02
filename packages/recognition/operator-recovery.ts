// Refusal of a song whose identification cannot be finished: by an operator for
// the one holding a shared recognition gate, or by the service for its own cases.
// Inspection only reads. Resolution refuses that song and opens the gate, and
// only when the journal proves the provider catalog was not changed. It sends
// nothing, and it keeps every answer and charge.
import { canonical, hashJson, hashText, insist, object } from "../community/common.ts";
import { providerJson, type ProviderResponse } from "../moderation/provider-http.ts";
import { releaseEnrollment } from "./failed-enrollment.ts";
import { gateEvent, hasGateHistory, recordedEvent, requireGateHistory } from "./gate-watch.ts";
import { acceptedIntent, originalOperationId, reservationId } from "./intent.ts";
import { recordingId, type Recording } from "./model.ts";
import { firstLookupAt, identificationAnswer, lookupRepeat, outdatedAnswer, withoutFingerprint } from "./original-identification.ts";
import { ORIGINAL_UNRESOLVED } from "./reservation-receipt.ts";
import type { OriginalCall, Reservation } from "./reservation-store.ts";
import { providerAnswer } from "./provider-answers.ts";
import { SERVICE_FAILING } from "./store.ts";

/** Longer than any request deadline and claim lease, so nothing is in flight. */
export const UNANSWERED_AFTER_MS = 10 * 60_000;
/** After this long an operator may end a song that got no usable answer, also
 * while the service would still repeat its lookup. */
export const UNAVAILABLE_AFTER_MS = 60 * 60_000;
/** A lookup that is stopped before it is sent never counts as a repeat, so a
 * song whose permission ended or whose community is gone ends here instead. */
export const ABANDONED_AFTER_MS = 7 * 24 * 60 * 60_000;
/** An operator ended a song that the service would keep at the gate. */
export const OPERATOR_RELEASED = "operator_released";
const REJECTED_UPLOAD_EVENT = "recovery:upload_rejected";
/** The service itself ended a song whose recording had failed. */
export const ENDED_EVENT = "recovery:enrollment_failed";

export type ResolvableReason = "identification_inconclusive" | "identification_unavailable" | "identification_unanswered" | "identification_superseded" | "upload_rejected";
export type BlockedReason = "evidence_invalid" | "match_unresolved" | "catalog_effect_uncertain" | "catalog_unsettled";
export type RecoveryInspection =
  | { status: "clear" }
  | { status: "blocked"; reason: BlockedReason; reservationId: string | null; communityId: string | null; evidenceSha256: string; releaseSha256?: string }
  | { status: "automatic" | "resolvable"; reason: string; reservationId: string; communityId: string; evidenceSha256: string;
      operationId: string | null; lastSentAt: number | null; answerStatus: number | null; releaseSha256?: string };

export interface JournalEvent { event_id: number; kind: string; evidence_json: string; created_at: number }
export interface Observation {
  gate: string | null; reservation: Reservation | null; call: OriginalCall | null; recording: Recording | null;
  readyAudio?: Pick<Recording, "recording_id" | "audio_bytes">;
  events: JournalEvent[]; others: number; unsettled: number; revision: number | null;
}
export interface EndedEnrollment { reservationId: string; recordingId: string; failedEventId: number; failureSha256: string;
  reason: "upload_rejected" | "processing_failed" | "verification_rejected" | "catalog_ambiguous" | "catalog_unclear" | "catalog_unanswered" | typeof OPERATOR_RELEASED }
interface UploadEvidence { reservationId: string; recordingId: string; rejected: { eventId: number; evidenceSha256: string }[] }

/** Count references other than the gate holder in both inspection and the
 * conditional writes. Only a withdrawal before a deletion of this recording
 * retires the association and its exact committed reservation. Bind namespace. */
export const OTHER_SOURCES = `(WITH holder AS (
    SELECT r.recording_id,r.reservation_id FROM shared_recognition_original_gate g
    JOIN shared_recognition_reservations r ON r.reservation_id=g.reservation_id AND r.namespace=g.namespace
    WHERE g.namespace=?
  ), prior AS (
    SELECT p.* FROM shared_recognition_publications p JOIN holder h ON h.recording_id=p.recording_id
    WHERE p.state='withdrawn' AND EXISTS(SELECT 1 FROM shared_recognition_events w
      WHERE w.recording_id=p.recording_id AND w.kind='withdrawal' AND json_extract(w.evidence_json,'$.associationId')=p.association_id
      AND w.event_id<(SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=p.recording_id AND kind='deleted'))
  )
  SELECT (SELECT count(*) FROM shared_recognition_publications p JOIN holder h ON h.recording_id=p.recording_id
          WHERE NOT EXISTS(SELECT 1 FROM prior WHERE association_id=p.association_id))
    +(SELECT count(*) FROM shared_recognition_reservations s JOIN holder h ON h.recording_id=s.recording_id
      WHERE s.reservation_id<>h.reservation_id AND s.state NOT IN ('held','cancelled')
      AND NOT (s.state='committed' AND EXISTS(SELECT 1 FROM prior WHERE namespace=s.namespace
        AND community_id=s.community_id AND publication_json=s.publication_json))))`;

/** One transaction, so the facts cannot come from different moments. */
export async function observe(db: D1Database, namespace: string): Promise<Observation> {
  const held = "(SELECT reservation_id FROM shared_recognition_original_gate WHERE namespace=?)",
    recording = `(SELECT recording_id FROM shared_recognition_reservations WHERE reservation_id=${held})`,
    primary = db.withSession("first-primary"), all = (sql: string, uses: number) => primary.prepare(sql).bind(...Array(uses).fill(namespace));
  const results = await primary.batch<Record<string, unknown>>([
    all("SELECT reservation_id FROM shared_recognition_original_gate WHERE namespace=?", 1),
    all(`SELECT * FROM shared_recognition_reservations WHERE reservation_id=${held} AND namespace=?`, 2),
    all(`SELECT * FROM shared_recognition_original_calls WHERE reservation_id=${held}`, 1),
    all(`SELECT * FROM shared_recognition_recordings WHERE recording_id=${recording} AND namespace=?`, 2),
    // Lookup answers and what they showed are reads. A confirmed deletion ends an earlier enrollment.
    all(`SELECT event_id,kind,evidence_json,created_at FROM shared_recognition_events WHERE recording_id=${recording}
      AND kind NOT IN ('receipt:lookup','receipt:delete','file_fault')
      AND event_id>COALESCE((SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=${recording} AND kind='deleted'),0) ORDER BY event_id`, 2),
    all(`SELECT ${OTHER_SOURCES} AS n`, 1),
    all("SELECT count(*) AS n FROM shared_recognition_recordings WHERE namespace=? AND state NOT IN ('ready','deleted')", 1),
    all("SELECT revision FROM shared_recognition_catalog_revision WHERE namespace=?", 1),
    // Before disposition the holder has no recording_id. Look for a ready
    // recording by the namespace and audio hash of its saved intent instead.
    all(`SELECT r.recording_id,r.audio_bytes FROM shared_recognition_reservations s
      JOIN shared_recognition_recordings r ON r.namespace=s.namespace
        AND r.audio_sha256=CASE WHEN json_valid(s.intent_json) THEN json_extract(s.intent_json,'$.audioSha256') END
      WHERE s.reservation_id=${held} AND s.namespace=? AND s.state='identification_unknown' AND r.state='ready'`, 2),
  ]);
  const row = <T>(i: number) => (results[i]!.results[0] ?? null) as T | null;
  const readyAudio = row<Observation["readyAudio"]>(8);
  return {
    ...(readyAudio ? { readyAudio } : {}),
    gate: row<{ reservation_id: string | null }>(0)?.reservation_id ?? null, reservation: row<Reservation>(1), call: row<OriginalCall>(2),
    recording: row<Recording>(3), events: results[4]!.results as unknown as JournalEvent[], others: row<{ n: number }>(5)!.n,
    unsettled: row<{ n: number }>(6)!.n, revision: row<{ revision: number }>(7)?.revision ?? null,
  };
}

/** The saved call belongs to this exact intent and is the only thing it did. */
export function originalCall(r: Reservation, call: OriginalCall | null) {
  try {
    const p = acceptedIntent(JSON.parse(r.intent_json)), operation = originalOperationId(r.reservation_id);
    if (canonical(p) !== r.intent_json || hashJson(p) !== r.intent_sha256 || reservationId(p) !== r.reservation_id ||
      p.namespace !== r.namespace || p.communityId !== r.community_id || p.jobId !== r.job_id ||
      r.posting_json !== null || r.publication_json !== null || !call || call.operation_id !== operation ||
      call.request_sha256 !== hashJson({ intent: hashJson(p), operation })) return null;
    return { intent: p, call };
  } catch { return null; }
}

/** The answer says that no file was stored. A conflict, timeout or unlisted
 * status may follow a stored file. */
export function definitelyRefused(value: unknown) {
  const receipt = object(value) as unknown as ProviderResponse;
  return !providerAnswer("upload", receipt).stored && typeof receipt.body === "string" && hashText(receipt.body) === receipt.bodySha256;
}
/** Every upload of this enrollment was refused or never sent, and nothing else
 * happened at the provider. Anything unexpected leaves the effect uncertain. */
export function rejectedUpload(o: Observation, now: number): UploadEvidence | null {
  const { recording: r, reservation, events } = o;
  if (!r || !reservation || r.state !== "failed" || r.provider_file_id !== null || r.provider_match_id !== null || r.lease_until > now || o.others !== 0) return null;
  const rejected: UploadEvidence["rejected"] = [], open = new Set<unknown>();
  try {
    for (const [i, event] of events.entries()) {
      const evidence = object(JSON.parse(event.evidence_json));
      if (event.kind === "upload_unknown") open.add(evidence.attempt);
      else if (event.kind === "upload_released") { if (!open.delete(evidence.attempt)) return null; }
      else if (event.kind === "receipt:upload") {
        if (!open.delete(evidence.attempt) || !definitelyRefused(evidence.receipt)) return null;
        rejected.push({ eventId: event.event_id, evidenceSha256: hashText(event.evidence_json) });
      } else if (event.kind === "pending" && evidence.reason === SERVICE_FAILING) continue;
      else if (event.kind !== "failed" || i !== events.length - 1 || evidence.reason !== "catalog_upload_rejected") return null;
    }
  } catch { return null; }
  if (open.size || !rejected.length || events.at(-1)!.kind !== "failed") return null;
  return { reservationId: reservation.reservation_id, recordingId: r.recording_id, rejected };
}

export type Decision = { status: "automatic" | "resolvable" | "blocked"; reason: string; upload?: UploadEvidence };
export function decide(o: Observation, now: number): Decision {
  const blocked = (reason: BlockedReason): Decision => ({ status: "blocked", reason }), automatic = (reason: string): Decision => ({ status: "automatic", reason }),
    resolvable = (reason: ResolvableReason, upload?: UploadEvidence): Decision => ({ status: "resolvable", reason, ...(upload ? { upload } : {}) });
  const r = o.reservation;
  if (!r) return blocked("evidence_invalid");
  if (r.state === "queued") return o.call ? blocked("evidence_invalid") : automatic("not_sent");
  if (["ready", "committing", "committed", "cancelled"].includes(r.state)) return automatic("releasing");
  const original = originalCall(r, o.call);
  if (!original) return blocked("evidence_invalid");
  const { call, intent } = original;
  if (r.state === "identification_unknown") {
    if (r.recording_id !== null || r.disposition_sha256 !== null) return blocked("evidence_invalid");
    if (call.state === "unknown") return now - call.started_at >= UNANSWERED_AFTER_MS ? resolvable("identification_unanswered") : automatic("identification_in_flight");
    let answer: ReturnType<typeof identificationAnswer>, repeat: ReturnType<typeof lookupRepeat>, outdated: boolean;
    let noMatch = false;
    try {
      const receipt = JSON.parse(call.receipt_json!) as ProviderResponse;
      answer = identificationAnswer(receipt);
      repeat = lookupRepeat(call, now, o.revision ?? call.catalog_revision);
      outdated = outdatedAnswer(receipt, call, o.revision ?? call.catalog_revision);
      if (answer === "conclusive") noMatch = object(providerJson(receipt).status).code === 1001;
    } catch { return blocked("evidence_invalid"); }
    if (answer === "invalid") return blocked("evidence_invalid");
    if (answer === "inconclusive") return resolvable("identification_inconclusive");
    // An answer about an older catalog decides nothing. The service asks again,
    // and this song has no recording, so refusing it leaves nothing uncertain.
    if (answer === "transient" || outdated) {
      if (repeat.kind !== "exhausted" && now - call.started_at < UNAVAILABLE_AFTER_MS) return automatic("identification_repeating");
      return resolvable(outdated ? "identification_superseded" : "identification_unavailable");
    }
    // A match or a no-match about this catalog is evidence about the song. Only
    // the service may act on it.
    if (call.catalog_revision !== o.revision) return blocked("evidence_invalid");
    // Age alone cannot turn a no-match into a conflict. Identical ready
    // audio can still hold the gate even after its publication is withdrawn.
    if (noMatch) {
      if (!o.readyAudio) return automatic("identification_answered");
      if (o.readyAudio.recording_id !== recordingId(intent) || o.readyAudio.audio_bytes !== intent.audioBytes) return blocked("evidence_invalid");
    }
    return now - call.started_at >= UNANSWERED_AFTER_MS ? blocked("match_unresolved") : automatic("identification_answered");
  }
  if (r.state !== "enrollment_pending" || !o.recording || o.recording.recording_id !== r.recording_id) return blocked("evidence_invalid");
  if (o.recording.state === "failed") {
    const upload = o.recording.creator_key === intent.creatorKey && o.recording.audio_sha256 === intent.audioSha256 ? rejectedUpload(o, now) : null;
    return upload ? resolvable("upload_rejected", upload) : blocked("catalog_effect_uncertain");
  }
  if (["deleting", "deleted"].includes(o.recording.state)) return blocked("catalog_effect_uncertain");
  const last = o.events.at(-1);
  if (o.recording.state === "pending" && last?.kind === "pending") return automatic(SERVICE_FAILING);
  if (["upload_unknown", "verification_unknown"].includes(o.recording.state) && (!last || now - last.created_at >= UNANSWERED_AFTER_MS))
    return blocked("catalog_effect_uncertain");
  // An answer was saved and the request is still open: the service is at fault.
  return automatic(o.recording.state.endsWith("_unknown") && last?.kind.startsWith("receipt:") ? SERVICE_FAILING : "enrolling");
}

const evidenceOf = (o: Observation) => hashJson({ purpose: "recognition-recovery-evidence/1", ...o,
  events: o.events.map(e => ({ eventId: e.event_id, kind: e.kind, createdAt: e.created_at, evidenceSha256: hashText(e.evidence_json) })) });

/** What an operator passes back, in place of the evidence, to end a song that
 * the service would keep. Null before the song has held the gate for ten
 * minutes, and for one that may have been posted. It names the song and its
 * lookup only: the state of a waiting song changes every minute. */
function releaseOf(o: Observation, now: number): string | null {
  const { reservation: r, call } = o;
  if (r?.state === "enrollment_pending" && o.others !== 0) return null;
  if (!r || o.gate !== r.reservation_id || !call || now - call.started_at < UNANSWERED_AFTER_MS || r.posting_json !== null || r.publication_json !== null ||
    !(r.state === "identification_unknown" ? r.recording_id === null
      : o.recording && (r.state === "enrollment_pending" ? ENROLLING : r.state === "cancelled" ? REMOVING : []).includes(o.recording.state))) return null;
  return hashJson({ purpose: "recognition-release/1", reservationId: r.reservation_id, recordingId: r.recording_id, lookup: releasedDisposition(r, call) });
}
/** Every state of a recording that is not in the catalog and not being removed. */
const ENROLLING = ["pending", "upload_unknown", "processing", "verification_unknown", "failed"];
/** A cancelled song whose file the service does not get rid of. */
const REMOVING = ["processing", "failed", "deleting"];

export async function inspectRecognition(db: D1Database, namespace: string, now: number): Promise<RecoveryInspection> {
  const o = await observe(db, namespace);
  if (o.gate === null) return o.unsettled === 0 ? { status: "clear" }
    : { status: "blocked", reason: "catalog_unsettled", reservationId: null, communityId: null, evidenceSha256: evidenceOf(o) };
  const { status, reason } = decide(o, now), release = releaseOf(o, now),
    identity = { reservationId: o.gate, evidenceSha256: evidenceOf(o), ...(release ? { releaseSha256: release } : {}) };
  if (status === "blocked") return { status, reason: reason as BlockedReason, communityId: o.reservation?.community_id ?? null, ...identity };
  let answerStatus: number | null = null;
  if (o.call?.state === "received") answerStatus = (JSON.parse(o.call.receipt_json!) as ProviderResponse).status;
  return { status, reason, communityId: o.reservation!.community_id, ...identity, operationId: o.call?.operation_id ?? null,
    lastSentAt: o.call?.started_at ?? null, answerStatus };
}

const saved = (call: OriginalCall) => call.receipt_json === null ? null : JSON.parse(call.receipt_json) as unknown;
const identificationDisposition = (call: OriginalCall) => hashJson({ reason: ORIGINAL_UNRESOLVED, request: call.request_sha256, answer: saved(call) });
/** The answer was a match or no-match about a catalog that has since moved. */
const supersededDisposition = (call: OriginalCall) => hashJson({ reason: "recognition_original_superseded", request: call.request_sha256,
  answer: saved(call), catalogRevision: call.catalog_revision });
/** Rests on the exact saved lookup, also where its answer was altered. */
const releasedDisposition = (r: Reservation, call: OriginalCall) => hashJson({ reason: OPERATOR_RELEASED, intent: r.intent_sha256,
  operation: call.operation_id, request: call.request_sha256, answer: call.receipt_json === null ? null : hashText(call.receipt_json) });
const uploadDisposition = (call: OriginalCall, upload: UploadEvidence) =>
  hashJson({ reason: "recognition_upload_rejected", request: call.request_sha256, answer: saved(call), upload });
export const endedDisposition = (call: OriginalCall, ended: EndedEnrollment) =>
  hashJson({ reason: "recognition_enrollment_failed", request: call.request_sha256, answer: saved(call), ended });

/** Why the service itself may end a song that has no recording, or null. An
 * identification changes nothing at the provider, so nothing stays uncertain.
 * Answers about our own access, altered answers and usable ones are not here. */
export function serviceRefusal(call: OriginalCall, revision: number, now: number): ResolvableReason | null {
  if (call.state === "unknown" || !call.receipt_json) return null;
  const receipt = JSON.parse(call.receipt_json) as ProviderResponse, answer = identificationAnswer(receipt);
  if (answer === "inconclusive") return withoutFingerprint(receipt) ? "identification_inconclusive" : null;
  const repeat = lookupRepeat(call, now, revision);
  if (repeat.kind === "none" || (repeat.kind !== "exhausted" && now - firstLookupAt(call) < ABANDONED_AFTER_MS)) return null;
  return answer === "transient" ? "identification_unavailable" : "identification_superseded";
}
export interface ServiceRefusal { reason: ResolvableReason; ageMs: number }
/** Ends such a song from this database alone, so an unreachable community or an
 * ended permission cannot keep it. Sends nothing, keeps every answer and charge,
 * and gives up the gate if the song has it. Changes nothing when anything moved,
 * or while the history that must record it is missing. */
export async function refuseUnresolved(db: D1Database, r: Reservation, call: OriginalCall | null, revision: number, now: number): Promise<ServiceRefusal | null> {
  if (r.state !== "identification_unknown" || r.recording_id !== null || r.disposition_sha256 !== null) return null;
  const original = originalCall(r, call);
  if (!original) return null;
  const c = original.call, reason = serviceRefusal(c, revision, now);
  if (reason === null || !await hasGateHistory(db)) return null;
  const id = r.reservation_id, ageMs = now - firstLookupAt(c),
    disposition = reason === "identification_superseded" ? supersededDisposition(c) : identificationDisposition(c),
    ended = "EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='held' AND disposition_sha256=?)";
  const results = await db.batch([
    db.prepare(`UPDATE shared_recognition_reservations SET state='held',disposition_sha256=?
      WHERE reservation_id=? AND namespace=? AND intent_json=? AND state='identification_unknown' AND recording_id IS NULL
      AND disposition_sha256 IS NULL AND posting_json IS NULL AND publication_json IS NULL
      AND EXISTS(SELECT 1 FROM shared_recognition_original_calls c WHERE c.reservation_id=? AND c.operation_id=? AND c.request_sha256=?
        AND c.state=? AND c.started_at=? AND c.catalog_revision=? AND c.receipt_json IS ?)`)
      .bind(disposition, id, r.namespace, r.intent_json, id, c.operation_id, c.request_sha256, c.state, c.started_at, c.catalog_revision, c.receipt_json),
    gateEvent(db, { namespace: r.namespace, holder: id, kind: "resolved", reason, actorRole: "service", evidenceSha256: disposition, at: now }, ended, [id, disposition]),
    db.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=NULL WHERE namespace=? AND reservation_id=? AND ${ended}`)
      .bind(r.namespace, id, id, disposition),
  ]);
  return results[0]!.meta.changes === 1 ? { reason, ageMs } : null;
}

/** Whether a held reservation was ended by such a refusal. Rebuilt from
 * the journal, never inferred from the hold alone. */
export async function operatorResolved(db: D1Database, r: Reservation, call: OriginalCall | null): Promise<boolean> {
  if (r.state !== "held" || !r.disposition_sha256) return false;
  if (r.recording_id === null && call && releasedDisposition(r, call) === r.disposition_sha256) return true;
  const original = originalCall(r, call);
  if (r.recording_id === null) {
    if (!original) return false;
    const answer = call!.state === "received" ? identificationAnswer(saved(call!) as ProviderResponse) : null;
    if (answer === "invalid") return false;
    if (answer === "conclusive") return supersededDisposition(call!) === r.disposition_sha256;
    return identificationDisposition(call!) === r.disposition_sha256;
  }
  const event = await db.withSession("first-primary").prepare(`SELECT kind,evidence_json FROM shared_recognition_events
    WHERE recording_id=? AND kind IN ('${REJECTED_UPLOAD_EVENT}','${ENDED_EVENT}') AND json_extract(evidence_json,'$.reservationId')=?`)
    .bind(r.recording_id, r.reservation_id).first<{ kind: string; evidence_json: string }>();
  if (event === null) return false;
  const evidence = JSON.parse(event.evidence_json) as unknown;
  if (!call || (!original && (evidence as EndedEnrollment).reason !== OPERATOR_RELEASED)) return false;
  return (event.kind === ENDED_EVENT ? endedDisposition(call!, evidence as EndedEnrollment) : uploadDisposition(call!, evidence as UploadEvidence)) === r.disposition_sha256;
}

export interface RecoveryResult { reservationId: string; dispositionSha256: string; alreadyResolved: boolean;
  /** When the history recorded it. Null for a refusal older than the history. */
  recordedAt: number | null }
/** Refuses the inspected song and opens the gate, or changes nothing. */
export async function resolveRecognition(db: D1Database, namespace: string,
  reviewed: { reservationId: string; evidenceSha256: string }, now: number): Promise<RecoveryResult> {
  const id = reviewed.reservationId, primary = () => db.withSession("first-primary");
  const outcome = async (alreadyResolved: boolean): Promise<RecoveryResult | null> => {
    const row = await primary().prepare("SELECT * FROM shared_recognition_reservations WHERE reservation_id=? AND namespace=?").bind(id, namespace).first<Reservation>(),
      call = await primary().prepare("SELECT * FROM shared_recognition_original_calls WHERE reservation_id=?").bind(id).first<OriginalCall>();
    const recorded = await recordedEvent(db, namespace, id, "resolved");
    return row && (await operatorResolved(db, row, call) || (row.state === "cancelled" && recorded)) ? { reservationId: id,
      dispositionSha256: row.disposition_sha256!, alreadyResolved, recordedAt: recorded?.created_at ?? null } : null;
  };
  await requireGateHistory(db);
  const o = await observe(db, namespace);
  if (o.gate !== id) {
    // A repeated command after a lost reply reports the first result.
    const earlier = await outcome(true);
    insist(earlier, "recognition_recovery_evidence_changed", 409);
    return earlier;
  }
  const released = releaseOf(o, now) === reviewed.evidenceSha256;
  insist(released || evidenceOf(o) === reviewed.evidenceSha256, "recognition_recovery_evidence_changed", 409);
  if (released && o.reservation!.state !== "identification_unknown") {
    const done = await releaseEnrollment(db, namespace, o, now) && await outcome(false);
    // A worker is at it, or it moved on. Nothing or everything was written.
    insist(done, "recognition_recovery_evidence_changed", 409);
    return done;
  }
  const decision: Decision = released ? { status: "resolvable", reason: OPERATOR_RELEASED } : decide(o, now);
  insist(decision.status === "resolvable", "recognition_recovery_not_resolvable", 409);
  const r = o.reservation!, call = o.call!, upload = decision.upload,
    disposition = released ? releasedDisposition(r, call) : upload ? uploadDisposition(call, upload)
      : decision.reason === "identification_superseded" ? supersededDisposition(call) : identificationDisposition(call);
  const gate = "EXISTS(SELECT 1 FROM shared_recognition_original_gate WHERE namespace=? AND reservation_id=?)",
    ended = "EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='held' AND disposition_sha256=?)";
  // Every fact the decision used is checked again by the write itself, so a
  // worker that moved first wins and this changes nothing.
  const hold = db.prepare(`UPDATE shared_recognition_reservations SET state='held',disposition_sha256=?
    WHERE reservation_id=? AND namespace=? AND intent_json=? AND posting_json IS NULL AND publication_json IS NULL AND ${gate}
    AND EXISTS(SELECT 1 FROM shared_recognition_original_calls c WHERE c.reservation_id=? AND c.operation_id=? AND c.request_sha256=?
      AND c.state=? AND c.started_at=? AND c.catalog_revision=? AND ${call.receipt_json === null ? "c.receipt_json IS NULL" : "c.receipt_json=?"})
    AND ${upload ? `state='enrollment_pending' AND recording_id=? AND EXISTS(SELECT 1 FROM shared_recognition_recordings q WHERE q.recording_id=?
      AND q.state='failed' AND q.provider_file_id IS NULL AND q.provider_match_id IS NULL AND q.attempt=? AND q.lease_until<=?)
      AND (SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=?)=?
      AND ${OTHER_SOURCES}=0`
      : "state='identification_unknown' AND recording_id IS NULL AND disposition_sha256 IS NULL"}`)
    .bind(disposition, id, namespace, r.intent_json, namespace, id, id, call.operation_id, call.request_sha256, call.state, call.started_at,
      call.catalog_revision, ...(call.receipt_json === null ? [] : [call.receipt_json]),
      ...(upload ? [upload.recordingId, upload.recordingId, o.recording!.attempt, now, upload.recordingId, o.events.at(-1)!.event_id, namespace] : []));
  const results = await db.batch([
    hold,
    gateEvent(db, { namespace, holder: id, kind: "resolved", reason: decision.reason, actorRole: "operator", evidenceSha256: reviewed.evidenceSha256, at: now },
      `${ended} AND ${gate}`, [id, disposition, namespace, id]),
    ...(upload ? [
      db.prepare(`INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
        SELECT recording_id,'${REJECTED_UPLOAD_EVENT}',?,? FROM shared_recognition_recordings WHERE recording_id=? AND state='failed' AND ${ended}`)
        .bind(canonical(upload), now, upload.recordingId, id, disposition),
      db.prepare(`INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
        SELECT recording_id,'deleted',?,? FROM shared_recognition_recordings WHERE recording_id=? AND state='failed' AND ${ended}`)
        .bind(canonical({ reason: "upload_never_accepted", reservationId: id }), now, upload.recordingId, id, disposition),
      // The provider never held a file, so there is none to delete. A new
      // accepted song may enroll the same audio again.
      db.prepare(`UPDATE shared_recognition_recordings SET state='deleted',claim_token=NULL,lease_until=0 WHERE recording_id=? AND state='failed' AND ${ended}`)
        .bind(upload.recordingId, id, disposition),
    ] : []),
    db.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=NULL WHERE namespace=? AND reservation_id=? AND ${ended}`)
      .bind(namespace, id, id, disposition),
  ]);
  const result = await outcome(results[0]!.meta.changes === 0);
  insist(result?.dispositionSha256 === disposition, "recognition_recovery_evidence_changed", 409);
  return result;
}
