// Ends a song whose recording can no longer enter the catalog, so that it stops
// nobody else's. Only a recording the worker itself has marked failed is ended.
// A request without an answer becomes one after an hour, and only on a look at
// which the provider answers and shows no file of this recording, or one that it
// has not finished in an hour of looks. The song's end and the gate are one
// transaction. The provider's file is removed afterwards, by the worker.
import { canonical, hashJson, hashText, object } from "../community/common.ts";
import { gateEvent, hasGateHistory, logGateAlert, type RecognitionGateAlertSink } from "./gate-watch.ts";
import { ENDED_EVENT, endedDisposition, observe, OPERATOR_RELEASED, originalCall, rejectedUpload, type EndedEnrollment, type Observation } from "./operator-recovery.ts";

/** A failure that proves nothing about the stored file leaves an operator this
 * long to adopt one before the song ends. */
export const UNCLEAR_FAILURE_ENDS_AFTER_MS = 60 * 60_000;
/** The next songs wait this long for the removal of an ended song's file. */
export const REMOVAL_GIVEN_UP_AFTER_MS = 10 * 60_000;
export const FILE_LEFT = "catalog_file_left";

function failure(o: Observation, now: number): EndedEnrollment | null {
  const { reservation: s, recording: r } = o, last = o.events.at(-1);
  if (!s || !o.call || !r || s.state !== "enrollment_pending" || s.recording_id !== r.recording_id || r.state !== "failed" ||
    r.lease_until > now || o.others !== 0 || last?.kind !== "failed") return null;
  const about = { reservationId: s.reservation_id, recordingId: r.recording_id, failedEventId: last.event_id, failureSha256: hashText(last.evidence_json) };
  let reason: unknown, file: unknown;
  try { ({ reason, file } = object(JSON.parse(last.evidence_json))); } catch { return null; }
  // An operator ends it also where the saved lookup was altered.
  if (reason === OPERATOR_RELEASED) return { ...about, reason };
  const original = originalCall(s, o.call);
  if (!original || r.creator_key !== original.intent.creatorKey || r.audio_sha256 !== original.intent.audioSha256) return null;
  if (rejectedUpload(o, now)) return { ...about, reason: "upload_rejected" };
  if (reason === "catalog_verification_rejected") return { ...about, reason: "verification_rejected" };
  // The provider's own word about its file, on a look or in its upload answer.
  if (reason === "catalog_processing_failed" || (reason === undefined && file !== undefined)) return { ...about, reason: "processing_failed" };
  if (reason === "catalog_unanswered") return { ...about, reason };
  if (now - last.created_at < UNCLEAR_FAILURE_ENDS_AFTER_MS) return null;
  return { ...about, reason: reason === "ambiguous_catalog_record" ? "catalog_ambiguous" : "catalog_unclear" };
}

/** Ends the song at the gate if its enrollment has failed for good, or changes
 * nothing. A worker or an operator that moved first wins. */
export async function endFailedEnrollment(db: D1Database, namespace: string, id: string, now: number): Promise<{ reason: string; ageMs: number } | null> {
  if (!await hasGateHistory(db)) return null;
  const o = await observe(db, namespace), ended = o.gate === id ? failure(o, now) : null;
  if (!ended) return null;
  const { reservation: s, call, recording: r } = o as { reservation: NonNullable<Observation["reservation"]>; call: NonNullable<Observation["call"]>; recording: NonNullable<Observation["recording"]> },
    disposition = endedDisposition(call, ended),
    done = "EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='held' AND disposition_sha256=?)";
  const event = (kind: string, evidence: object) => db.prepare(`INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
    SELECT recording_id,?,?,? FROM shared_recognition_recordings WHERE recording_id=? AND state='failed' AND ${done}`)
    .bind(kind, canonical(evidence), now, r.recording_id, id, disposition);
  const results = await db.batch([
    db.prepare(`UPDATE shared_recognition_reservations SET state='held',disposition_sha256=?
      WHERE reservation_id=? AND namespace=? AND intent_json=? AND state='enrollment_pending' AND recording_id=? AND posting_json IS NULL AND publication_json IS NULL
      AND EXISTS(SELECT 1 FROM shared_recognition_original_gate WHERE namespace=? AND reservation_id=?)
      AND EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND operation_id=? AND request_sha256=? AND receipt_json IS ?)
      AND EXISTS(SELECT 1 FROM shared_recognition_recordings WHERE recording_id=? AND state='failed' AND attempt=? AND lease_until<=?)
      AND (SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=? AND kind<>'receipt:lookup')=?
      AND NOT EXISTS(SELECT 1 FROM shared_recognition_publications WHERE recording_id=?)
      AND NOT EXISTS(SELECT 1 FROM shared_recognition_reservations o WHERE o.recording_id=? AND o.reservation_id<>? AND o.state NOT IN ('held','cancelled'))`)
      .bind(disposition, id, namespace, s.intent_json, r.recording_id, namespace, id, id, call.operation_id, call.request_sha256, call.receipt_json,
        r.recording_id, r.attempt, now, r.recording_id, ended.failedEventId, r.recording_id, r.recording_id, id),
    gateEvent(db, { namespace, holder: id, kind: "resolved", reason: ended.reason, actorRole: ended.reason === OPERATOR_RELEASED ? "operator" : "service", evidenceSha256: disposition, at: now }, done, [id, disposition]),
    event(ENDED_EVENT, ended),
    // A refused upload stored nothing, so there is no file to remove.
    ...(ended.reason === "upload_rejected" ? [
      event("deleted", { reason: "upload_never_accepted", reservationId: id }),
      db.prepare(`UPDATE shared_recognition_recordings SET state='deleted',claim_token=NULL,lease_until=0 WHERE recording_id=? AND state='failed' AND ${done}`)
        .bind(r.recording_id, id, disposition),
    ] : []),
    db.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=NULL WHERE namespace=? AND reservation_id=? AND ${done}`)
      .bind(namespace, id, id, disposition),
  ]);
  return results[0]!.meta.changes === 1 ? { reason: ended.reason, ageMs: Math.max(0, now - o.events[0]!.created_at) } : null;
}

/** Ends the song at the gate for an operator, whatever its recording waits for.
 * The recording fails first, and then the song ends as any failed one does: its
 * file is removed, or noted if it may be left. A stop in between is finished by
 * the service. Nothing changes while a worker has the recording. */
export async function releaseEnrollment(db: D1Database, namespace: string, o: Observation, now: number): Promise<boolean> {
  const s = o.reservation!, r = o.recording!;
  if (s.state === "cancelled") {
    // The song is over already. Its removal gets its ten minutes, and then the
    // file is left and noted, as for any other ended song.
    const id = s.reservation_id, over = `EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='cancelled' AND recording_id=?)
      AND EXISTS(SELECT 1 FROM shared_recognition_original_gate WHERE namespace=? AND reservation_id=?)`, facts = [id, r.recording_id, namespace, id];
    const ended = { reservationId: id, recordingId: r.recording_id, reason: OPERATOR_RELEASED };
    const [saved] = await db.batch([
      db.prepare(`INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at) SELECT recording_id,?,?,? FROM shared_recognition_recordings
        WHERE recording_id=? AND state NOT IN ('ready','deleted') AND ${over}`).bind(ENDED_EVENT, canonical(ended), now, r.recording_id, ...facts),
      gateEvent(db, { namespace, holder: id, kind: "resolved", reason: OPERATOR_RELEASED, actorRole: "operator", evidenceSha256: hashJson(ended), at: now }, over, facts),
      db.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=NULL WHERE namespace=? AND reservation_id=? AND ${over}`).bind(namespace, id, ...facts),
    ]);
    return saved!.meta.changes === 1;
  }
  const held = `recording_id=? AND namespace=? AND state=? AND attempt=? AND lease_until<=?
      AND EXISTS(SELECT 1 FROM shared_recognition_original_gate WHERE namespace=? AND reservation_id=?)
      AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND recording_id=? AND state='enrollment_pending' AND posting_json IS NULL AND publication_json IS NULL)
      AND NOT EXISTS(SELECT 1 FROM shared_recognition_publications WHERE recording_id=?)`,
    binds = [r.recording_id, namespace, r.state, r.attempt, now, namespace, s.reservation_id, s.reservation_id, r.recording_id, r.recording_id];
  const results = await db.batch([
    db.prepare(`INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
      SELECT recording_id,'failed',?,? FROM shared_recognition_recordings WHERE ${held}`).bind(canonical({ reason: OPERATOR_RELEASED }), now, ...binds),
    db.prepare(`UPDATE shared_recognition_recordings SET state='failed',claim_token=NULL,lease_until=0 WHERE ${held}`).bind(...binds),
  ]);
  return results[0]!.meta.changes === 1 && await endFailedEnrollment(db, namespace, s.reservation_id, now) !== null;
}

interface EndedRecording {
  reservationId: string | null;
  at: number;
  reason: EndedEnrollment["reason"] | "withdrawn";
}

/** Use the first durable start of removal. Later deletion events only add
 * evidence. A failed song may already have ended at the gate. For a final
 * withdrawal, identify the reservation from the withdrawn publication. */
export async function removalStart(db: D1Database, id: string): Promise<EndedRecording> {
  const row = await db.withSession("first-primary").prepare(`WITH own AS (
    SELECT * FROM shared_recognition_events WHERE recording_id=?1
      AND kind IN ('failed','withdrawal','deleting','${ENDED_EVENT}') AND event_id>COALESCE(
      (SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=?1 AND kind='deleted'),0))
    SELECT e.kind,e.created_at,e.evidence_json,
      (SELECT created_at FROM own WHERE kind='failed' ORDER BY event_id DESC LIMIT 1) AS failed_at,
      (SELECT q.reservation_id FROM own w JOIN shared_recognition_publications p
          ON p.recording_id=w.recording_id AND p.association_id=json_extract(w.evidence_json,'$.associationId')
        JOIN shared_recognition_reservations q ON q.recording_id=p.recording_id AND q.publication_json=p.publication_json
        WHERE w.kind='withdrawal' AND p.state='withdrawn' AND q.state='committed' ORDER BY w.event_id DESC LIMIT 1) AS withdrawn,
      (SELECT reservation_id FROM shared_recognition_reservations WHERE recording_id=?1 AND state='cancelled'
        ORDER BY rowid DESC LIMIT 1) AS cancelled
    FROM own e WHERE kind IN ('${ENDED_EVENT}','deleting') ORDER BY event_id LIMIT 1`)
    .bind(id).first<{ kind: string; created_at: number; evidence_json: string; failed_at: number | null;
      withdrawn: string | null; cancelled: string | null }>();
  if (!row) throw Error("recognition_removal_start_missing");
  if (row.kind === ENDED_EVENT) {
    const { reservationId, reason } = JSON.parse(row.evidence_json) as EndedEnrollment;
    return { reservationId, reason, at: row.created_at };
  }
  // Cancellation of an already failed recording without a selected file
  // has always counted from the failure, even before its first cleanup run.
  if (row.failed_at !== null && !JSON.parse(row.evidence_json).fileId)
    return { reservationId: row.cancelled, reason: "catalog_unanswered", at: row.failed_at };
  return { reservationId: row.withdrawn ?? row.cancelled, reason: "withdrawn", at: row.created_at };
}

/** Tells the operator, once, that a file may still be at the provider. */
export async function noteFileLeft(db: D1Database, namespace: string, recordingId: string, ended: EndedRecording, now: number,
  sink: RecognitionGateAlertSink = logGateAlert) {
  const evidence = hashJson({ reason: FILE_LEFT, recordingId, reservationId: ended.reservationId, endedAt: ended.at });
  const saved = await gateEvent(db, { namespace, holder: ended.reservationId ?? "catalog", kind: "alert", reason: FILE_LEFT, actorRole: "service", evidenceSha256: evidence, at: now },
    "NOT EXISTS(SELECT 1 FROM shared_recognition_gate_events WHERE namespace=? AND kind='alert' AND evidence_sha256=?)", [namespace, evidence]).run();
  if (saved.meta.changes !== 1) return;
  try { sink({ event: "recognition_gate_alert", reservationId: ended.reservationId, status: "file_left", reason: FILE_LEFT, heldMs: Math.max(0, now - ended.at) }); }
  catch { /* The saved note stands without its log line. */ }
}
