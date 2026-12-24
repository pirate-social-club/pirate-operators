// Durable, redacted history of the shared recognition gate: an alert when it is
// held too long or a song waits too long for its lookup, and who ended or
// repaired a hold. Every field is a fixed word,
// a hash or a number, so no provider answer, community or credential is kept.
import { insist } from "../community/common.ts";
import { inspectRecognition } from "./operator-recovery.ts";

export const GATE_ALERT_AFTER_MS = 10 * 60_000;
export const GATE_ALERT_REPEAT_MS = 60 * 60_000;
/** Holder name when no song is at the gate but the catalog still admits none. */
const CATALOG = "catalog";

export interface RecognitionGateAlert {
  event: "recognition_gate_alert";
  /** Null when no song is at the gate. */
  reservationId: string | null;
  /** `waiting`: a song waits for its next lookup without the gate.
   * `refused`: the service itself ended the song.
   * `file_left`: an ended song's file may still be at the provider. */
  status: "automatic" | "resolvable" | "blocked" | "waiting" | "refused" | "file_left";
  reason: string;
  heldMs: number;
}
export type RecognitionGateAlertSink = (alert: RecognitionGateAlert) => void;
/** Default sink: one JSON line on the Worker's error log. */
export const logGateAlert: RecognitionGateAlertSink = alert => { console.error(JSON.stringify(alert)); };

export interface GateEvent {
  namespace: string; holder: string; kind: "resolved" | "adopted" | "late_answer" | "alert";
  reason: string; actorRole: "service" | "operator"; evidenceSha256: string; at: number;
}
/** One history row, written only where `condition` holds and only once. */
export const gateEvent = (db: D1Database, e: GateEvent, condition = "1=1", binds: unknown[] = []) =>
  db.prepare(`INSERT INTO shared_recognition_gate_events(namespace,holder,kind,reason,actor_role,evidence_sha256,created_at)
    SELECT ?,?,?,?,?,?,? WHERE ${condition} ON CONFLICT DO NOTHING`)
    .bind(e.namespace, e.holder, e.kind, e.reason, e.actorRole, e.evidenceSha256, e.at, ...binds);
export const recordedEvent = (db: D1Database, namespace: string, holder: string, kind: GateEvent["kind"], evidenceSha256?: string) =>
  db.withSession("first-primary").prepare(`SELECT reason,evidence_sha256,created_at FROM shared_recognition_gate_events
    WHERE namespace=? AND holder=? AND kind=?${evidenceSha256 === undefined ? "" : " AND evidence_sha256=?"} ORDER BY event_id LIMIT 1`)
    .bind(namespace, holder, kind, ...(evidenceSha256 === undefined ? [] : [evidenceSha256]))
    .first<{ reason: string; evidence_sha256: string; created_at: number }>();
/** False on an installation whose database has not had the history migration. */
export const hasGateHistory = async (db: D1Database) => await db.withSession("first-primary")
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='shared_recognition_gate_events'").first() !== null;
/** An operator change without a record of it is not allowed. */
export async function requireGateHistory(db: D1Database) {
  insist(await hasGateHistory(db), "recognition_recovery_audit_unavailable", 503);
}

/** One look each minute. The first look at a holder starts its clock in the
 * database, so a restart cannot reset it. The alert is saved before it is
 * reported, once after ten minutes and then once an hour while it lasts. */
export async function watchGate(db: D1Database, namespace: string, now: number, sink: RecognitionGateAlertSink = logGateAlert) {
  const primary = db.withSession("first-primary");
  const seen = await primary.prepare(`SELECT COALESCE((SELECT reservation_id FROM shared_recognition_original_gate WHERE namespace=?),
    CASE WHEN EXISTS(SELECT 1 FROM shared_recognition_recordings WHERE namespace=? AND state NOT IN ('ready','deleted')) THEN '${CATALOG}' END) AS holder`)
    .bind(namespace, namespace).first<{ holder: string | null }>();
  const holder = seen?.holder ?? null;
  if (holder === null) {
    await primary.prepare("DELETE FROM shared_recognition_gate_watch WHERE namespace=?").bind(namespace).run();
    return;
  }
  await primary.prepare(`INSERT INTO shared_recognition_gate_watch(namespace,holder,since) VALUES(?,?,?) ON CONFLICT(namespace)
    DO UPDATE SET holder=excluded.holder,since=excluded.since,alerted_at=NULL WHERE holder<>excluded.holder`).bind(namespace, holder, now).run();
  const watch = await primary.prepare("SELECT holder,since,alerted_at FROM shared_recognition_gate_watch WHERE namespace=?")
    .bind(namespace).first<{ holder: string; since: number; alerted_at: number | null }>();
  if (watch?.holder !== holder || now - watch.since <= GATE_ALERT_AFTER_MS ||
    (watch.alerted_at !== null && now - watch.alerted_at < GATE_ALERT_REPEAT_MS)) return;
  const found = await inspectRecognition(db, namespace, now);
  // It moved while this looked. The next look starts from the new holder.
  if (found.status === "clear" || (found.reservationId ?? CATALOG) !== holder) return;
  const heldMs = now - watch.since, unchanged = "FROM shared_recognition_gate_watch WHERE namespace=? AND holder=? AND since=? AND alerted_at IS ?",
    binds = [namespace, holder, watch.since, watch.alerted_at];
  const results = await db.batch([
    db.prepare(`INSERT INTO shared_recognition_gate_events(namespace,holder,kind,reason,actor_role,evidence_sha256,held_ms,created_at)
      SELECT namespace,holder,'alert',?,'service',?,?,? ${unchanged}`).bind(found.reason, found.evidenceSha256, heldMs, now, ...binds),
    db.prepare("UPDATE shared_recognition_gate_watch SET alerted_at=? WHERE namespace=? AND holder=? AND since=? AND alerted_at IS ?").bind(now, ...binds),
  ]);
  if (results[1]!.meta.changes !== 1) return;
  try { sink({ event: "recognition_gate_alert", reservationId: found.reservationId, status: found.status, reason: found.reason, heldMs }); }
  catch { /* The saved alert stands without its log line. */ }
}

const WAITING = "identification_waiting";
/** One look each minute at the songs that wait without the gate. Their age runs
 * from the first lookup, so other songs passing the gate do not reset it. One
 * alert for all of them, for the oldest, after ten minutes and then hourly. */
export async function watchWaiting(db: D1Database, namespace: string, now: number, sink: RecognitionGateAlertSink = logGateAlert) {
  const first = "COALESCE(CASE WHEN json_valid(c.receipt_json) THEN json_extract(c.receipt_json,'$.attempts[0].startedAt') END,c.started_at)";
  const oldest = await db.withSession("first-primary").prepare(`SELECT r.reservation_id AS id,${first} AS since,c.request_sha256 AS request
    FROM shared_recognition_reservations r JOIN shared_recognition_original_calls c ON c.reservation_id=r.reservation_id
    WHERE r.namespace=? AND r.state='identification_unknown' AND r.recording_id IS NULL AND c.state='received'
      AND NOT EXISTS(SELECT 1 FROM shared_recognition_original_gate g WHERE g.namespace=r.namespace AND g.reservation_id=r.reservation_id)
    ORDER BY since,id LIMIT 1`).bind(namespace).first<{ id: string; since: number; request: string }>();
  if (!oldest || now - oldest.since <= GATE_ALERT_AFTER_MS) return;
  const saved = await db.prepare(`INSERT INTO shared_recognition_gate_events(namespace,holder,kind,reason,actor_role,evidence_sha256,held_ms,created_at)
    SELECT ?,?,'alert','${WAITING}','service',?,?,? WHERE NOT EXISTS(SELECT 1 FROM shared_recognition_gate_events
      WHERE namespace=? AND kind='alert' AND reason='${WAITING}' AND created_at>?)`)
    .bind(namespace, oldest.id, oldest.request, now - oldest.since, now, namespace, now - GATE_ALERT_REPEAT_MS).run();
  if (saved.meta.changes !== 1) return;
  try { sink({ event: "recognition_gate_alert", reservationId: oldest.id, status: "waiting", reason: WAITING, heldMs: now - oldest.since }); }
  catch { /* The saved alert stands without its log line. */ }
}
