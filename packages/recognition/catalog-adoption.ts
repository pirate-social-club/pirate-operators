// Operator repair of a song held because its catalog upload has no usable
// answer. The provider's own file listing is read once. A file is adopted only
// when that listing shows exactly one finished file carrying this recording's
// title and marker in the reviewed bucket. Nothing is uploaded, deleted or
// charged, and an empty listing never proves that an upload was not stored.
//
// The listing cannot show which bytes were stored, so adoption never makes a
// recording ready. The service must still hear the song and match that file.
import { canonical, CommunityError, hashJson, hashText, insist, object } from "../community/common.ts";
import { gateEvent, recordedEvent, requireGateHistory } from "./gate-watch.ts";
import { exactCatalogFile, recordingId, type CatalogEnrollment, type CatalogFile, type RecognitionCatalog, type Recording } from "./model.ts";
import { RecognitionStore } from "./store.ts";
import { decide, observe, originalCall, UNANSWERED_AFTER_MS, type Observation } from "./operator-recovery.ts";

/** absent: not listed, which proves nothing about an upload that was sent.
 * unavailable: the provider gave no usable listing. */
export type ReadbackFinding = "absent" | "ambiguous" | "processing" | "provider_failed" | "mismatched" | "unavailable";
export type CatalogReadback = { reservationId: string; recordingState: Recording["state"] } &
  ({ status: "adoptable"; evidenceSha256: string } | { status: "held"; finding: ReadbackFinding });
export interface AdoptionResult { reservationId: string; evidenceSha256: string; recordedAt: number; alreadyAdopted: boolean }
type Catalog = Pick<RecognitionCatalog, "find">;

/** Failures that say nothing against the stored file. A verification that was
 * answered and rejected is not one: asking again would be a new paid lookup. */
const repairable = new Set(["ambiguous_catalog_record", "catalog_upload_rejected", "catalog_processing_failed"]);
/** The held recording, when only the provider's own record can settle it. */
function uncertainRecording(o: Observation, now: number): Recording | null {
  const { reservation, recording: r } = o;
  if (!reservation || !r || decide(o, now).reason !== "catalog_effect_uncertain" || r.lease_until > now) return null;
  const p = originalCall(reservation, o.call)?.intent;
  if (!p || r.creator_key !== p.creatorKey || r.audio_sha256 !== p.audioSha256 || r.audio_bytes !== p.audioBytes ||
    r.recording_id !== recordingId(p) || (r.provider_file_id === null) !== (r.provider_match_id === null)) return null;
  const last = o.events.at(-1);
  if (!last || now - last.created_at < UNANSWERED_AFTER_MS) return null;
  try {
    // Without a known file, one of this recording's own uploads must have been
    // sent. Otherwise a listed file came from somewhere else.
    const sent = new Set<unknown>();
    for (const event of o.events) {
      const { attempt } = object(JSON.parse(event.evidence_json));
      if (event.kind === "upload_unknown") sent.add(attempt);
      else if (event.kind === "upload_released") sent.delete(attempt);
    }
    if (r.provider_file_id === null && !sent.size) return null;
    if (r.state === "upload_unknown" || r.state === "verification_unknown") return r;
    if (r.state !== "failed" || last.kind !== "failed") return null;
    const { reason, file } = object(JSON.parse(last.evidence_json));
    return repairable.has(String(reason)) || (reason === undefined && file !== undefined) ? r : null;
  } catch { return null; }
}

async function listed(catalog: Catalog, r: Recording, enrollment: CatalogEnrollment): Promise<CatalogFile | ReadbackFinding> {
  try {
    const found = await catalog.find(r, new AbortController().signal, async () => {}, enrollment);
    if (found.outcome === "none") return found.unproven ? "mismatched" : "absent";
    if (found.outcome === "ambiguous") return "ambiguous";
    if (found.outcome !== "exact") return "unavailable";
    const { file } = found;
    if (!exactCatalogFile(r, file) || (r.provider_file_id !== null && (r.provider_file_id !== file.fileId || r.provider_match_id !== file.matchId))) return "mismatched";
    return file.state === "ready" ? file : file.state === "processing" ? "processing" : "provider_failed";
  } catch (error) {
    // A listed file with this title that is not provably this recording.
    return error instanceof CommunityError && ["recognition_catalog_record_invalid", "invalid_object"].includes(error.code) ? "mismatched" : "unavailable";
  }
}

/** Binds what was reviewed: this song, its journal and this exact file. A
 * worker's claim counter is left out, because it moves every minute. */
const evidenceOf = (o: Observation, r: Recording, file: CatalogFile) => hashJson({ purpose: "recognition-adoption-evidence/1",
  reservationId: o.gate, intentSha256: o.reservation!.intent_sha256, requestSha256: o.call!.request_sha256, answerSha256: hashText(o.call!.receipt_json ?? ""),
  recording: { recordingId: r.recording_id, state: r.state, fileId: r.provider_file_id, matchId: r.provider_match_id },
  events: o.events.map(e => ({ eventId: e.event_id, kind: e.kind, evidenceSha256: hashText(e.evidence_json) })), file });

async function review(db: D1Database, namespace: string, catalog: Catalog, now: number) {
  const o = await observe(db, namespace), r = uncertainRecording(o, now);
  insist(r, "recognition_adoption_not_applicable", 409);
  let found = await listed(catalog, r, await new RecognitionStore(db, namespace).enrollment(r.recording_id));
  if (typeof found !== "string" && await db.withSession("first-primary").prepare(`SELECT recording_id FROM shared_recognition_recordings
    WHERE namespace=? AND recording_id<>? AND (provider_file_id=? OR provider_match_id=?) LIMIT 1`)
    .bind(namespace, r.recording_id, found.fileId, found.matchId).first()) found = "mismatched";
  return { o, r, found };
}

/** Reads the provider listing once and reports. It writes nothing. */
export async function readbackCatalog(db: D1Database, namespace: string, catalog: Catalog, now: number): Promise<CatalogReadback> {
  const { o, r, found } = await review(db, namespace, catalog, now), about = { reservationId: o.gate!, recordingState: r.state };
  return typeof found === "string" ? { status: "held", finding: found, ...about }
    : { status: "adoptable", evidenceSha256: evidenceOf(o, r, found), ...about };
}

/** Reads the listing again and adopts the reviewed file, or changes nothing.
 * The song keeps the gate until the service has verified it. */
export async function adoptCatalogFile(db: D1Database, namespace: string, catalog: Catalog,
  reviewed: { reservationId: string; evidenceSha256: string }, now: number): Promise<AdoptionResult> {
  const { reservationId: id, evidenceSha256: evidence } = reviewed;
  await requireGateHistory(db);
  const outcome = async (alreadyAdopted: boolean): Promise<AdoptionResult | null> => {
    const row = await recordedEvent(db, namespace, id, "adopted", evidence);
    return row && { reservationId: id, evidenceSha256: evidence, recordedAt: row.created_at, alreadyAdopted };
  };
  // A repeated command after a lost reply reports the first result.
  const earlier = await outcome(true);
  if (earlier) return earlier;
  const { o, r, found } = await review(db, namespace, catalog, now);
  insist(o.gate === id && typeof found !== "string" && evidenceOf(o, r, found) === evidence, "recognition_adoption_evidence_changed", 409);
  // The history row is written only if every reviewed fact still holds, and the
  // two changes after it only if that row exists. All of it is one transaction.
  const adopted = `EXISTS(SELECT 1 FROM shared_recognition_gate_events WHERE namespace=? AND holder=? AND kind='adopted' AND evidence_sha256=?)`;
  const results = await db.batch([
    gateEvent(db, { namespace, holder: id, kind: "adopted", reason: r.state, actorRole: "operator", evidenceSha256: evidence, at: now },
      `EXISTS(SELECT 1 FROM shared_recognition_original_gate WHERE namespace=? AND reservation_id=?)
      AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND recording_id=? AND state='enrollment_pending')
      AND EXISTS(SELECT 1 FROM shared_recognition_recordings WHERE recording_id=? AND namespace=? AND state=? AND lease_until<=?
        AND ${r.provider_file_id === null ? "provider_file_id IS NULL AND provider_match_id IS NULL" : "provider_file_id=? AND provider_match_id=?"})
      AND (SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=? AND kind NOT IN ('receipt:lookup','file_fault'))=?
      AND NOT EXISTS(SELECT 1 FROM shared_recognition_recordings WHERE namespace=? AND recording_id<>? AND (provider_file_id=? OR provider_match_id=?))`,
      [namespace, id, id, r.recording_id, r.recording_id, namespace, r.state, now, ...(r.provider_file_id === null ? [] : [r.provider_file_id, r.provider_match_id]),
        r.recording_id, o.events.at(-1)!.event_id, namespace, r.recording_id, found.fileId, found.matchId]),
    db.prepare(`INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
      SELECT recording_id,'recovery:catalog_adopted',?,? FROM shared_recognition_recordings WHERE recording_id=? AND state=? AND ${adopted}`)
      .bind(canonical({ reservationId: id, evidenceSha256: evidence, priorState: r.state, file: found }), now, r.recording_id, r.state, namespace, id, evidence),
    // Clearing the claim makes a late reply from an earlier worker unusable.
    db.prepare(`UPDATE shared_recognition_recordings SET state='processing',provider_file_id=?,provider_match_id=?,claim_token=NULL,lease_until=0
      WHERE recording_id=? AND state=? AND ${adopted}`).bind(found.fileId, found.matchId, r.recording_id, r.state, namespace, id, evidence),
  ]);
  const result = await outcome(results[0]!.meta.changes === 0);
  insist(result, "recognition_adoption_evidence_changed", 409);
  return result;
}
