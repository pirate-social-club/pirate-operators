// Looks again, a few times, for the file of an ended song that could not be
// removed or was not listed when its song ended. Nobody waits for it: the
// recording is already settled, or has been posted again and is ready.
import { canonical, hashJson, token } from "../community/common.ts";
import { FILE_LEFT } from "./failed-enrollment.ts";
import { gateEvent } from "./gate-watch.ts";
import type { CatalogFile, Recording } from "./model.ts";
import type { RecognitionStore } from "./store.ts";
import type { EnrollmentDependencies, EnrollmentResult } from "./worker.ts";

/** After the song's end was noted. Each look is charged, so there are few. */
export const LEFTOVER_LOOKS_AFTER_MS: readonly number[] = [10, 60, 6 * 60, 24 * 60, 3 * 24 * 60, 7 * 24 * 60].map((m) => m * 60_000);
const LEASE_MS = 120_000;

/** Recordings whose last deletion left a file, with the looks made since. */
const LEFT = `SELECT e.recording_id AS id,e.created_at AS since,json_extract(e.evidence_json,'$.reservationId') AS song,
    (SELECT count(*) FROM shared_recognition_events l WHERE l.recording_id=e.recording_id AND l.kind='leftover_look' AND l.event_id>e.event_id) AS looks
  FROM shared_recognition_events e JOIN shared_recognition_recordings r ON r.recording_id=e.recording_id
  WHERE r.namespace=? AND r.state IN ('deleted','ready') AND r.lease_until<=? AND e.kind='deleted' AND json_extract(e.evidence_json,'$.reason')='${FILE_LEFT}'
    AND NOT EXISTS(SELECT 1 FROM shared_recognition_events n WHERE n.recording_id=e.recording_id AND n.event_id>e.event_id AND n.kind IN ('deleted','leftover_removed'))`;
type Left = { id: string; since: number; song: string; looks: number };
const due = (l: Left, now: number) => l.looks < LEFTOVER_LOOKS_AFTER_MS.length && now - l.since >= LEFTOVER_LOOKS_AFTER_MS[l.looks]!;

export async function dueLeftovers(db: D1Database, namespace: string, now: number, limit = 5): Promise<string[]> {
  const { results } = await db.withSession("first-primary").prepare(`${LEFT} AND e.created_at>? ORDER BY e.event_id DESC LIMIT 200`)
    .bind(namespace, now, now - 2 * LEFTOVER_LOOKS_AFTER_MS.at(-1)!).all<Left>();
  return results.filter((l) => due(l, now)).slice(0, limit).map((l) => l.id);
}

/** One look, if one is due. The lease keeps the enrollment worker away, also
 * from a song that takes this recording up again meanwhile. */
export async function cleanLeftover(store: RecognitionStore, id: string, deps: Pick<EnrollmentDependencies, "catalog" | "authorizeEffect">,
  signal: AbortSignal = new AbortController().signal): Promise<EnrollmentResult> {
  const db = store.database, now = store.now();
  const left = await db.withSession("first-primary").prepare(`${LEFT} AND e.recording_id=?`).bind(store.namespace, now, id).first<Left>();
  if (!left || !due(left, now)) return "idle";
  const r = await db.withSession("first-primary").prepare(`UPDATE shared_recognition_recordings SET claim_token=?,lease_until=?,attempt=attempt+1
    WHERE recording_id=? AND namespace=? AND state IN ('deleted','ready') AND lease_until<=? RETURNING *`)
    .bind(token(), now + LEASE_MS, id, store.namespace, now).first<Recording>();
  if (!r) return "idle";
  const event = (kind: string) => db.prepare("INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at) VALUES(?,?,?,?)")
    .bind(id, kind, canonical({ reservationId: left.song, attempt: r.attempt }), store.now());
  const beforeSend = (effect: "lookup" | "delete") => async () => {
    await deps.authorizeEffect(effect, r);
    await store.requireClaim(r);
    signal.throwIfAborted();
  };
  try {
    // Counted before it is made, so that a failing look is not made for ever.
    await event("leftover_look").run();
    const found = await deps.catalog.find(r, signal, beforeSend("lookup"));
    const files: CatalogFile[] = found.outcome === "exact" ? [found.file, ...(found.others ?? [])] : found.outcome === "ambiguous" ? found.files : [];
    // A song posted again has a file of its own, which stays.
    const old = files.filter((file) => r.state === "deleted" || file.fileId !== r.provider_file_id);
    let removed = old.length > 0;
    for (const file of old)
      if (await deps.catalog.remove({ ...r, state: "deleting", provider_file_id: file.fileId }, signal, beforeSend("delete")) !== "deleted") removed = false;
    if (!removed) return "waiting";
    await db.batch([event("leftover_removed"), gateEvent(db, { namespace: store.namespace, holder: left.song, kind: "alert", reason: "catalog_file_removed",
      actorRole: "service", evidenceSha256: hashJson({ reason: "catalog_file_removed", recordingId: id, reservationId: left.song }), at: store.now() })]);
    return "deleted";
  } finally { await store.release(r); }
}
