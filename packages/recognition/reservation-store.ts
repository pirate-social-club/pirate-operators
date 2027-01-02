import { canonical, hashJson, hashText, insist } from "../community/common.ts";
import { earlierCommercialMatch, identificationAnswer, originalMatches, standingHits, supersededAnswers, type SupersededAnswer } from "./original-identification.ts";
import { gateEvent, hasGateHistory } from "./gate-watch.ts";
import type { ProviderResponse } from "../moderation/provider-http.ts";
import { operatorResolved, originalCall } from "./operator-recovery.ts";
import { ORIGINAL_UNRESOLVED } from "./reservation-receipt.ts";
import { associationId, recordingId, verifiedPublication, type VerifiedPublication } from "./model.ts";
import { acceptedIntent, originalOperationId, reservationId, type AcceptedIntent, type PostingBinding } from "./intent.ts";

export interface Reservation {
  reservation_id: string; namespace: string; community_id: string; job_id: string;
  intent_json: string; intent_sha256: string;
  state: "queued" | "identification_unknown" | "enrollment_pending" | "ready" | "committing" | "committed" | "cancelled" | "held";
  recording_id: string | null; posting_json: string | null; publication_json: string | null;
  disposition_sha256: string | null;
}
export interface ReservationSnapshot extends Reservation { recording_state: string | null; catalog_revision: number; }
export interface OriginalCall { operation_id: string; request_sha256: string; catalog_revision: number; state: "unknown" | "received"; receipt_json: string | null;
  /** When the latest request for this operation was journaled. */
  started_at: number; }

/** Reconstruct the reason from this intent's retained identification, never
 * from the presence of a generic hold alone. No provider data leaves the store.
 * With `earlier`, the refusal rests on an earlier commercial match, whatever the
 * latest answer says, so no private hit has to be proven. */
function musicEvidence(p: AcceptedIntent, call: OriginalCall, earlier: boolean) {
  const operation=originalOperationId(reservationId(p)), request=hashJson({intent:hashJson(p),operation});
  insist(call.state==="received" && call.receipt_json && call.operation_id===operation &&
    call.request_sha256===request,"recognition_original_unknown",409);
  const receipt=JSON.parse(call.receipt_json), hits=earlier?{privateIds:[] as string[],marks:[] as unknown[]}:originalMatches(receipt);
  insist(hits,"recognition_original_receipt_conflict",409);
  // Keep the internal reason distinct without revealing a private hit on the
  // wire. The refusal remains verifiable after source withdrawal.
  const reason=hits.privateIds.length ? "recognition_original_creator_conflict" : "recognition_music_match";
  return {digest:hashJson({reason,request,receipt}),hits};
}

// The first withdrawn publication and its following deletion remain evidence
// even if the original creator later enrolls the recording again.
const priorCreator = `SELECT r.creator_key,p.association_id,p.publication_json,w.event_id AS withdrawal,
    w.evidence_json AS proof,d.event_id AS deletion,d.evidence_json AS outcome
  FROM shared_recognition_recordings r
  JOIN shared_recognition_publications p ON p.recording_id=r.recording_id AND p.namespace=r.namespace
  JOIN shared_recognition_events w ON w.recording_id=r.recording_id AND w.kind='withdrawal'
    AND json_extract(w.evidence_json,'$.associationId')=p.association_id
  JOIN shared_recognition_events d ON d.recording_id=r.recording_id AND d.kind='deleted' AND d.event_id>w.event_id
  WHERE r.recording_id=? AND r.namespace=? AND r.audio_sha256=? AND r.audio_bytes=? AND r.creator_key<>?
    AND p.state='withdrawn' AND json_extract(p.publication_json,'$.creatorKey')=r.creator_key
  ORDER BY w.event_id,d.event_id LIMIT 1`;
const priorBinds = (p: AcceptedIntent) => [recordingId(p),p.namespace,p.audioSha256,p.audioBytes,p.creatorKey];
// A live ready recording owned by another creator blocks a false no-match
// on identical bytes without mutating the existing recording or its sources.
const livePublication = `SELECT r.creator_key,p.association_id,p.publication_json
  FROM shared_recognition_recordings r
  JOIN shared_recognition_publications p ON p.recording_id=r.recording_id AND p.namespace=r.namespace
  WHERE r.recording_id=? AND r.namespace=? AND r.audio_sha256=? AND r.audio_bytes=? AND r.creator_key<>?
    AND r.state='ready' AND p.state='active' AND json_extract(p.publication_json,'$.creatorKey')=r.creator_key`;
const liveProvisional = `SELECT r.creator_key,s.reservation_id,s.intent_sha256
  FROM shared_recognition_recordings r
  JOIN shared_recognition_reservations s ON s.recording_id=r.recording_id AND s.namespace=r.namespace
  WHERE r.recording_id=? AND r.namespace=? AND r.audio_sha256=? AND r.audio_bytes=? AND r.creator_key<>?
    AND r.state='ready' AND s.reservation_id<>? AND s.state IN ('enrollment_pending','ready','committing')
    AND json_extract(s.intent_json,'$.creatorKey')=r.creator_key`;
const liveConflictDigest = (source: Record<string, unknown>, call: OriginalCall) =>
  hashJson({reason:"recognition_live_creator_conflict",source,request:call.request_sha256,
    answer:hashText(call.receipt_json!),revision:call.catalog_revision,startedAt:call.started_at});

/** New songs of one community that may be looked up in 24 hours, unless the
 * service's configuration says another number. */
export const DAILY_SONGS=300;
const DAY_MS=24*60*60_000;
/** firstLookupAt() for a call row c. */
const FIRST_LOOKUP=`COALESCE(CASE WHEN json_valid(c.receipt_json) THEN json_extract(c.receipt_json,'$.attempts[0].startedAt') END,c.started_at)`;
/** True while the community of one song has had fewer first lookups in the last
 * 24 hours than it may. A song counts once, from its first lookup: a repeat
 * keeps that time in its answer. Binds reservation, since, since, limit. */
const ROOM=`(SELECT count(*) FROM shared_recognition_reservations own
  JOIN shared_recognition_reservations n ON n.namespace=own.namespace AND n.community_id=own.community_id
  JOIN shared_recognition_original_calls c ON c.reservation_id=n.reservation_id
  WHERE own.reservation_id=? AND c.started_at>? AND ${FIRST_LOOKUP}>?)<?`;
/** How long an answered lookup keeps the gate for a community that is away. */
export const COMMUNITY_AWAY_ENDS_AFTER_MS=60*60_000;
export class ReservationStore {
  readonly database: D1Database;
  readonly namespace: string;
  constructor(database: D1Database, namespace: string) {
    this.database = database;
    this.namespace = namespace;
  }
  /** Each snapshot has its own first-primary anchor; one joined atomic observation. */
  async snapshot(id: string, community: string) {
    return this.database.withSession("first-primary").prepare(`SELECT p.*,r.state AS recording_state,c.revision AS catalog_revision
      FROM shared_recognition_reservations p LEFT JOIN shared_recognition_recordings r ON r.recording_id=p.recording_id AND r.namespace=p.namespace
      JOIN shared_recognition_catalog_revision c ON c.namespace=p.namespace WHERE p.reservation_id=? AND p.namespace=? AND p.community_id=?`)
      .bind(id,this.namespace,community).first<ReservationSnapshot>();
  }
  /** The stored reservation of one job once recognition is behind it. From then
   * on a status question changes nothing here, and its intent is settled. */
  async pastRecognition(community: string, jobId: string) {
    return this.database.withSession("first-primary").prepare(`SELECT reservation_id,intent_json,state FROM shared_recognition_reservations
      WHERE namespace=? AND community_id=? AND job_id=? AND state IN ('ready','committing','committed')`)
      .bind(this.namespace,community,jobId).first<Pick<Reservation,"reservation_id"|"intent_json"|"state">>();
  }
  /** The intent this service accepted for one job, whatever became of it. */
  async acceptedJob(community: string, jobId: string) {
    const row=await this.database.withSession("first-primary").prepare("SELECT intent_json FROM shared_recognition_reservations WHERE namespace=? AND community_id=? AND job_id=?")
      .bind(this.namespace,community,jobId).first<{intent_json:string}>();
    return row?acceptedIntent(JSON.parse(row.intent_json)):null;
  }
  async accept(input: AcceptedIntent) {
    const p=acceptedIntent(input), id=reservationId(p);
    insist(p.namespace===this.namespace,"recognition_namespace_mismatch",403);
    await this.database.batch([
      this.database.prepare("INSERT INTO shared_recognition_catalog_revision(namespace) VALUES(?) ON CONFLICT DO NOTHING").bind(this.namespace),
      this.database.prepare("INSERT INTO shared_recognition_original_gate(namespace) VALUES(?) ON CONFLICT DO NOTHING").bind(this.namespace),
      this.database.prepare(`INSERT INTO shared_recognition_reservations(reservation_id,namespace,community_id,job_id,intent_json,intent_sha256,state)
        VALUES(?,?,?,?,?,?,'queued') ON CONFLICT DO NOTHING`).bind(id,this.namespace,p.communityId,p.jobId,canonical(p),hashJson(p)),
    ]);
    const row=await this.snapshot(id,p.communityId);
    insist(row?.intent_json===canonical(p),"recognition_reservation_conflict",409);
    return row;
  }
  async call(id: string) {
    return this.database.withSession("first-primary").prepare("SELECT * FROM shared_recognition_original_calls WHERE reservation_id=?")
      .bind(id).first<OriginalCall>();
  }
  /** The gate as one song may take it: its own, or free while no recording is
   * unfinished. Binds namespace, reservation, namespace. */
  private static readonly open=`EXISTS(SELECT 1 FROM shared_recognition_original_gate g WHERE g.namespace=? AND (g.reservation_id=?
    OR ((g.reservation_id IS NULL OR EXISTS(SELECT 1 FROM shared_recognition_reservations old WHERE old.reservation_id=g.reservation_id AND old.state='cancelled'))
      AND NOT EXISTS(SELECT 1 FROM shared_recognition_recordings q WHERE q.namespace=? AND q.state NOT IN ('ready','deleted')))))`;
  /** Takes the gate in the transaction that journals a send, and only there.
   * A song that cannot send must never hold it. */
  private take(id: string, condition: string, binds: unknown[]) {
    return this.database.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=? WHERE namespace=? AND ${ReservationStore.open} AND ${condition}`)
      .bind(id,this.namespace,this.namespace,id,this.namespace,...binds);
  }
  /** Gives the gate up where `condition` proves that this song only waits. */
  private give(id: string, condition: string, binds: unknown[]) {
    return this.database.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=NULL WHERE namespace=? AND reservation_id=? AND ${condition}`)
      .bind(this.namespace,id,...binds);
  }
  /** A look only: dispatching decides again. It spares a song that cannot be
   * next the sample, the checks and the authorization. */
  async requireOpen(id: string) {
    const row=await this.database.withSession("first-primary").prepare(`SELECT ${ReservationStore.open} AS open`).bind(this.namespace,id,this.namespace).first<{open:number}>();
    insist(row?.open===1,"recognition_catalog_pending",409);
  }
  /** A look only, as above: dispatching counts again. */
  async roomToday(id: string, dailySongs: number, now: number) {
    const row=await this.database.withSession("first-primary").prepare(`SELECT ${ROOM} AS room`).bind(id,now-DAY_MS,now-DAY_MS,dailySongs).first<{room:number}>();
    return row?.room===1;
  }
  /** Communities whose songs all wait for tomorrow. */
  static readonly fullToday=`SELECT n.community_id FROM shared_recognition_original_calls c JOIN shared_recognition_reservations n ON n.reservation_id=c.reservation_id
    WHERE n.namespace=? AND c.started_at>? AND ${FIRST_LOOKUP}>?
    GROUP BY n.community_id HAVING count(*)>=?`;
  static fullTodayBinds(namespace: string, dailySongs: number, now: number) { return [namespace,now-DAY_MS,now-DAY_MS,dailySongs]; }
  /** Both non-resetting charges, made while the gate is open to this song. The
   * gate itself is taken by dispatch() at the send boundary, so a failure before
   * it sends nothing, holds nobody up and leaves the reservation queued: the next
   * run repeats begin() under the same operation and charges. */
  async begin(p: AcceptedIntent, limits: {service: number; community: number}) {
    const id=reservationId(p), operation=originalOperationId(id),
      scopes=[`recognition:${p.namespace}:original`, `recognition:${p.namespace}:${p.communityId}:original`],
      request=hashJson({intent:hashJson(p),operation});
    await this.database.batch([
      ...scopes.map((scope,i)=>this.database.prepare("INSERT INTO shared_recognition_quota_limits(scope,ceiling) VALUES(?,?) ON CONFLICT DO NOTHING").bind(scope,i===0?limits.service:limits.community)),
      ...scopes.map(scope=>this.database.prepare(`INSERT INTO shared_recognition_quota_charges(operation_id,scope)
        SELECT ?,? WHERE ${ReservationStore.open} AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='queued') ON CONFLICT DO NOTHING`)
        .bind(operation,scope,this.namespace,id,this.namespace,id)),
    ]);
    const ceilings=await this.database.withSession("first-primary").prepare("SELECT scope,ceiling FROM shared_recognition_quota_limits WHERE scope IN (?,?)").bind(...scopes).all<{scope:string;ceiling:number}>();
    insist(scopes.every((s,i)=>ceilings.results.find(r=>r.scope===s)?.ceiling===(i===0?limits.service:limits.community)),"recognition_quota_changed",409);
    await this.requireOpen(id);
    return {operation_id:operation,request_sha256:request};
  }
  /** A candidate only. Recheck the same facts atomically when yielding. */
  async queuedBlocker(p: AcceptedIntent) {
    const row=await this.database.withSession("first-primary").prepare(`SELECT r.reservation_id,r.intent_json
      FROM shared_recognition_original_gate g JOIN shared_recognition_reservations r
        ON r.reservation_id=g.reservation_id AND r.namespace=g.namespace
      WHERE g.namespace=? AND r.community_id=? AND r.reservation_id<>? AND r.state='queued'
        AND r.recording_id IS NULL AND r.posting_json IS NULL AND r.publication_json IS NULL
        AND r.disposition_sha256 IS NULL
        AND NOT EXISTS(SELECT 1 FROM shared_recognition_original_calls c WHERE c.reservation_id=r.reservation_id)`)
      .bind(this.namespace,p.communityId,reservationId(p)).first<{reservation_id:string;intent_json:string}>();
    if(!row) return null;
    const old=acceptedIntent(JSON.parse(row.intent_json));
    return old.communityId===p.communityId && old.namespace===this.namespace &&
      reservationId(old)===row.reservation_id && old.ownerAuthorizationSha256!==p.ownerAuthorizationSha256 ? old : null;
  }
  /** A retired intent can yield its own fence until dispatch wins the race.
   * Keep its reservation and both quota charges for later reconciliation. */
  async yieldUndispatched(p: AcceptedIntent) {
    const id=reservationId(p);
    insist(p.namespace===this.namespace,"recognition_namespace_mismatch",403);
    const result=await this.database.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=NULL
      WHERE namespace=? AND reservation_id=?
        AND EXISTS(SELECT 1 FROM shared_recognition_reservations
          WHERE reservation_id=? AND namespace=? AND community_id=? AND intent_sha256=? AND intent_json=?
            AND state='queued' AND recording_id IS NULL AND posting_json IS NULL AND publication_json IS NULL
            AND disposition_sha256 IS NULL)
        AND NOT EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=?)`)
      .bind(this.namespace,id,id,this.namespace,p.communityId,hashJson(p),canonical(p),id).run();
    return result.meta.changes===1;
  }
  /** The last step before the provider request: take the gate, journal the call
   * as unknown and move the reservation out of queued, in one transaction.
   * Only one run can insert it; any other run stops here without sending. From
   * this point an unanswered request is unknown and recovers only from a receipt.
   * The community's songs of the last 24 hours are counted here, with the send. */
  async dispatch(id: string, operation: string, request: string, now: number, dailySongs = DAILY_SONGS) {
    const room=[id,now-DAY_MS,now-DAY_MS,dailySongs];
    const results=await this.database.batch([
      this.take(id,`EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='queued')
        AND NOT EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=?) AND ${ROOM}`,[id,id,...room]),
      this.database.prepare(`INSERT INTO shared_recognition_original_calls(operation_id,reservation_id,request_sha256,catalog_revision,state,started_at)
        SELECT ?,?,?,revision,'unknown',? FROM shared_recognition_catalog_revision c WHERE namespace=?
        AND EXISTS(SELECT 1 FROM shared_recognition_original_gate WHERE namespace=? AND reservation_id=?)
        AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='queued') AND ${ROOM} ON CONFLICT DO NOTHING`)
        .bind(operation,id,request,now,this.namespace,this.namespace,id,id,...room),
      this.database.prepare(`UPDATE shared_recognition_reservations SET state='identification_unknown' WHERE reservation_id=? AND state='queued'
        AND EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND operation_id=?)`).bind(id,id,operation),
    ]);
    insist(results[1]!.meta.changes===1,(await this.call(id))?"recognition_original_journal_changed":"recognition_catalog_pending",409);
  }
  /** Undoes dispatch() only for a request that provably never reached the
   * transport: the unanswered call of this operation and the gate go, and the
   * reservation returns to queued with its charges. Anything else leaves the
   * call journaled. */
  async release(id: string, operation: string) {
    await this.database.batch([
      this.database.prepare(`DELETE FROM shared_recognition_original_calls WHERE reservation_id=? AND operation_id=? AND state='unknown' AND receipt_json IS NULL`)
        .bind(id,operation),
      this.database.prepare(`UPDATE shared_recognition_reservations SET state='queued' WHERE reservation_id=? AND state='identification_unknown'
        AND NOT EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=?)`).bind(id,id),
      this.give(id,`EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='queued')
        AND NOT EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=?)`,[id,id]),
    ]);
    insist(!(await this.call(id)),"recognition_original_release_unresolved",409);
  }
  /** A song that only waits for its next lookup gives up the gate. Its saved
   * answer decides nothing, so no later write can rest on it: a repeat takes the
   * gate again and is judged against the catalog as it is then. */
  async yieldWaiting(id: string, call: OriginalCall) {
    await this.give(id,`EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND operation_id=? AND state='received' AND receipt_json=? AND started_at=?)
      AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='identification_unknown' AND recording_id IS NULL)`,
      [id,call.operation_id,call.receipt_json,call.started_at,id]).run();
  }
  /** The song's own community cannot be asked, or its permission is over. A song
   * whose recording is ready needs the gate no more. One whose lookup was
   * answered an hour ago gives it up, and its answer counts as outdated with
   * that: nothing was sent to the catalog, so it asks again when it can. */
  async yieldAway(id: string, now: number) {
    const call=await this.call(id), given: D1PreparedStatement[]=[
      this.give(id,`EXISTS(SELECT 1 FROM shared_recognition_reservations s JOIN shared_recognition_recordings r ON r.recording_id=s.recording_id
        WHERE s.reservation_id=? AND s.state='enrollment_pending' AND r.state='ready')`,[id])];
    if(call?.state==="received" && call.receipt_json && now-call.started_at>=COMMUNITY_AWAY_ENDS_AFTER_MS &&
      identificationAnswer(JSON.parse(call.receipt_json) as ProviderResponse)==="conclusive") {
      const own=`EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='identification_unknown' AND recording_id IS NULL)
        AND EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND operation_id=? AND state='received' AND receipt_json=? AND started_at=? AND catalog_revision=?)`,
        binds=[id,id,call.operation_id,call.receipt_json,call.started_at,call.catalog_revision];
      given.push(
        this.database.prepare(`UPDATE shared_recognition_catalog_revision SET revision=revision+1 WHERE namespace=? AND revision=?
          AND EXISTS(SELECT 1 FROM shared_recognition_original_gate WHERE namespace=? AND reservation_id=?) AND ${own}`)
          .bind(this.namespace,call.catalog_revision,this.namespace,id,...binds),
        this.give(id,`${own} AND EXISTS(SELECT 1 FROM shared_recognition_catalog_revision WHERE namespace=? AND revision>?)`,[...binds,this.namespace,call.catalog_revision]));
    }
    await this.database.batch(given);
  }
  /** Saves the one outstanding answer, and gives up the gate with it when the
   * answer says nothing about the song. Answers superseded by a repeat are
   * already in the pending row and stay beside the new one. Saving the same
   * answer again changes nothing. A song an operator refused accepts nothing
   * more: its late reply is noted once, by hash, and is not an error. */
  async received(id: string, operation: string, receipt: object, now = Date.now()) {
    const call=await this.call(id), prior=call?.receipt_json??null, attempts=supersededAnswers(prior===null?{}:JSON.parse(prior)),
      json=canonical({...receipt,...(attempts.length?{attempts}:{})});
    const save=this.database.prepare(`UPDATE shared_recognition_original_calls SET state='received',receipt_json=?
      WHERE reservation_id=? AND operation_id=? AND state='unknown' AND receipt_json IS ?
        AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='identification_unknown')`)
      .bind(json,id,operation,prior,id);
    await this.database.batch([save,...(identificationAnswer(receipt as ProviderResponse)==="transient"
      ?[this.give(id,`EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND operation_id=? AND state='received' AND receipt_json=?)
        AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='identification_unknown' AND recording_id IS NULL)`,[id,operation,json,id])]:[])]);
    const after=await this.call(id);
    if(after?.receipt_json===json) return;
    const row=await this.database.withSession("first-primary").prepare("SELECT * FROM shared_recognition_reservations WHERE reservation_id=? AND namespace=?")
      .bind(id,this.namespace).first<Reservation>();
    insist(row && after?.operation_id===operation && await operatorResolved(this.database,row,after),"recognition_original_receipt_conflict",409);
    // The refusal already stands. Without the history table only the note is lost.
    if(!await hasGateHistory(this.database)) return;
    await gateEvent(this.database,{namespace:this.namespace,holder:id,kind:"late_answer",reason:"identification",actorRole:"service",evidenceSha256:hashText(json),at:now}).run();
  }
  /** Journals one repeat of a lookup whose saved answer said nothing about the
   * song, under its first operation and charges, and takes the gate with it. The exact
   * earlier answer is the compare-and-set token, so one worker can send it. The
   * call is unknown until answered; the earlier answers stay in it. The new
   * answer is judged against the catalog as it is now. */
  repeat(id: string, call: OriginalCall, attempts: SupersededAnswer[], now: number) {
    const pending=canonical({attempts}), prior=call.receipt_json!;
    return {
      dispatching: async()=>{
        const results=await this.database.batch([
          this.take(id,`EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND operation_id=? AND state='received' AND receipt_json=? AND started_at=?)
            AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='identification_unknown' AND recording_id IS NULL)`,
            [id,call.operation_id,prior,call.started_at,id]),
          this.database.prepare(`UPDATE shared_recognition_original_calls SET state='unknown',receipt_json=?,started_at=?,
          catalog_revision=(SELECT revision FROM shared_recognition_catalog_revision WHERE namespace=?)
          WHERE reservation_id=? AND operation_id=? AND state='received' AND receipt_json=? AND started_at=?
          AND EXISTS(SELECT 1 FROM shared_recognition_original_gate WHERE namespace=? AND reservation_id=?)
          AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='identification_unknown')
          AND NOT EXISTS(SELECT 1 FROM shared_recognition_recordings WHERE namespace=? AND state NOT IN ('ready','deleted'))`)
          .bind(pending,now,this.namespace,id,call.operation_id,prior,call.started_at,this.namespace,id,id,this.namespace),
        ]);
        insist(results[1]!.meta.changes===1,"recognition_original_journal_changed",409);
      },
      /** Only for a repeat that provably never reached the transport. */
      release: async()=>{
        const results=await this.database.batch([
          this.database.prepare(`UPDATE shared_recognition_original_calls SET state='received',receipt_json=?,started_at=?,catalog_revision=?
          WHERE reservation_id=? AND operation_id=? AND state='unknown' AND receipt_json=? AND started_at=?`).bind(prior,call.started_at,call.catalog_revision,id,call.operation_id,pending,now),
          this.give(id,`EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND operation_id=? AND state='received' AND receipt_json=? AND started_at=?)`,
            [id,call.operation_id,prior,call.started_at]),
        ]);
        insist(results[0]!.meta.changes===1,"recognition_original_release_unresolved",409);
      },
    };
  }
  // A catalog no-match does not release a published or live recording's creator.
  // Bind the local refusal to the original answer, never to a provider hit.
  private validateConflictCall(p: AcceptedIntent, call: OriginalCall) {
    const receipt=call.receipt_json && JSON.parse(call.receipt_json);
    if(receipt && earlierCommercialMatch(receipt)) return null;
    insist(call.state==="received" && receipt && identificationAnswer(receipt)==="conclusive"
      && call.operation_id===originalOperationId(reservationId(p)) && call.request_sha256===hashJson({intent:hashJson(p),operation:call.operation_id}),
      "recognition_original_receipt_conflict",409);
    return receipt as ProviderResponse;
  }
  private async creatorConflict(p: AcceptedIntent, call: OriginalCall) {
    const prior=await this.database.withSession("first-primary").prepare(priorCreator).bind(...priorBinds(p)).first<Record<string,unknown>>();
    if(!prior) return null;
    if(!this.validateConflictCall(p,call)) return null;
    return {prior,digest:hashJson({reason:"recognition_published_creator_conflict",prior,request:call.request_sha256,
      answer:hashText(call.receipt_json!),revision:call.catalog_revision,startedAt:call.started_at})};
  }
  private async liveCreatorConflict(p: AcceptedIntent, call: OriginalCall) {
    const id=reservationId(p), primary=this.database.withSession("first-primary");
    const pub=await primary.prepare(`${livePublication} ORDER BY p.association_id LIMIT 1`).bind(...priorBinds(p)).first<Record<string,unknown>>();
    const prov=pub?null:await primary.prepare(`${liveProvisional} ORDER BY s.reservation_id LIMIT 1`).bind(...priorBinds(p),id).first<Record<string,unknown>>();
    if(!pub && !prov) return null;
    const receipt=this.validateConflictCall(p,call);
    if(!receipt) return null;
    try { if(originalMatches(receipt)!==null) return null; } catch { return null; }
    const kind=pub?"publication" as const:"provisional" as const;
    const row=pub??prov!;
    const source=kind==="publication"
      ? {kind,creator_key:row.creator_key,association_id:row.association_id,publication_json:row.publication_json}
      : {kind,creator_key:row.creator_key,reservation_id:row.reservation_id,intent_sha256:row.intent_sha256};
    return {kind,row,digest:liveConflictDigest(source,call)};
  }
  private async provenLiveCreatorConflict(p: AcceptedIntent, call: OriginalCall, digest: string) {
    const id=reservationId(p), primary=this.database.withSession("first-primary");
    const pubs=await primary.prepare(`SELECT json_extract(p.publication_json,'$.creatorKey') AS creator_key,p.association_id,p.publication_json
      FROM shared_recognition_recordings r
      JOIN shared_recognition_publications p ON p.recording_id=r.recording_id AND p.namespace=r.namespace
      WHERE r.recording_id=? AND r.namespace=? AND r.audio_sha256=? AND r.audio_bytes=? AND r.creator_key<>?
        AND json_extract(p.publication_json,'$.creatorKey')=r.creator_key ORDER BY p.association_id`)
      .bind(...priorBinds(p)).all<Record<string,unknown>>();
    const provs=await primary.prepare(`SELECT json_extract(s.intent_json,'$.creatorKey') AS creator_key,s.reservation_id,s.intent_sha256
      FROM shared_recognition_recordings r
      JOIN shared_recognition_reservations s ON s.recording_id=r.recording_id AND s.namespace=r.namespace
      WHERE r.recording_id=? AND r.namespace=? AND r.audio_sha256=? AND r.audio_bytes=?
        AND s.reservation_id<>? AND json_extract(s.intent_json,'$.creatorKey')<>? ORDER BY s.reservation_id`)
      .bind(recordingId(p),p.namespace,p.audioSha256,p.audioBytes,id,p.creatorKey).all<Record<string,unknown>>();
    if(!pubs.results.length && !provs.results.length) return false;
    const receipt=this.validateConflictCall(p,call);
    if(!receipt) return false;
    try { if(originalMatches(receipt)!==null) return false; } catch { return false; }
    return pubs.results.some(r=>liveConflictDigest({kind:"publication",creator_key:r.creator_key,association_id:r.association_id,publication_json:r.publication_json},call)===digest)
      || provs.results.some(r=>liveConflictDigest({kind:"provisional",creator_key:r.creator_key,reservation_id:r.reservation_id,intent_sha256:r.intent_sha256},call)===digest);
  }
  /** The public state of a reservation. A refusal is named only when the
   * journal still proves which refusal it was. */
  async receiptState(p: AcceptedIntent, row: ReservationSnapshot) {
    if(row.state==="held" && await operatorResolved(this.database,row,await this.call(row.reservation_id))) return ORIGINAL_UNRESOLVED;
    if(row.state!=="held" || !row.disposition_sha256 || row.recording_id!==null ||
      row.recording_state!==null || row.posting_json!==null || row.publication_json!==null) return row.state;
    const id=reservationId(p), call=await this.call(id);
    if(call && originalCall(row,call) && row.intent_json===canonical(p) &&
      ((await this.creatorConflict(p,call))?.digest===row.disposition_sha256
        || await this.provenLiveCreatorConflict(p,call,row.disposition_sha256))) return ORIGINAL_UNRESOLVED;
    // A song refused before earlier matches counted rests on its latest answer.
    const proven=(c: OriginalCall)=>(c.receipt_json!==null && earlierCommercialMatch(JSON.parse(c.receipt_json)) &&
      musicEvidence(p,c,true).digest===row.disposition_sha256) || musicEvidence(p,c,false).digest===row.disposition_sha256;
    insist(row.reservation_id===id && row.intent_sha256===hashJson(p) && row.intent_json===canonical(p) &&
      call && proven(call),"recognition_original_receipt_conflict",409);
    return "recognition_music_match";
  }
  /** Terminal refusal consumes the original lookup and retains its receipt.
   * Release only the gate for this exact call at the observed catalog revision. */
  async refuseMusic(p: AcceptedIntent, call: OriginalCall) {
    insist(p.namespace===this.namespace,"recognition_namespace_mismatch",403);
    const id=reservationId(p), {digest:evidence,hits}=musicEvidence(p,call,
      call.receipt_json!==null && earlierCommercialMatch(JSON.parse(call.receipt_json))),
      privateIds=await standingHits(this.database,this.namespace,hits);
    // Provider IDs are unique within a namespace. Every private hit must
    // still refer to a live recording by another creator at the write.
    // A missing, withdrawn or potentially reusable hit keeps the gate.
    await this.database.batch([
      this.database.prepare(`UPDATE shared_recognition_reservations SET state='held',disposition_sha256=?
        WHERE reservation_id=? AND namespace=? AND community_id=? AND job_id=? AND intent_sha256=? AND intent_json=?
        AND state='identification_unknown' AND disposition_sha256 IS NULL AND recording_id IS NULL
        AND posting_json IS NULL AND publication_json IS NULL AND EXISTS(
          SELECT 1 FROM shared_recognition_original_gate g
          JOIN shared_recognition_catalog_revision c ON c.namespace=g.namespace
          JOIN shared_recognition_original_calls a ON a.reservation_id=g.reservation_id AND a.catalog_revision=c.revision
          WHERE g.namespace=? AND g.reservation_id=? AND c.revision=? AND a.state='received'
          AND a.operation_id=? AND a.request_sha256=? AND a.receipt_json=?)
        AND (SELECT count(*) FROM shared_recognition_recordings r
          WHERE r.namespace=? AND r.state='ready' AND r.creator_key<>?
          AND r.provider_match_id IN (SELECT value FROM json_each(?))
          AND (EXISTS(SELECT 1 FROM shared_recognition_publications source
                        WHERE source.recording_id=r.recording_id AND source.state='active')
            OR EXISTS(SELECT 1 FROM shared_recognition_reservations source
                        WHERE source.recording_id=r.recording_id AND source.state IN ('enrollment_pending','ready','committing'))))=?`)
        .bind(evidence,id,this.namespace,p.communityId,p.jobId,hashJson(p),canonical(p),
          this.namespace,id,call.catalog_revision,call.operation_id,call.request_sha256,call.receipt_json,
          this.namespace,p.creatorKey,JSON.stringify(privateIds),privateIds.length),
      this.database.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=NULL WHERE namespace=? AND reservation_id=?
        AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='held' AND disposition_sha256=?)`)
        .bind(this.namespace,id,id,evidence),
    ]);
    const row=await this.snapshot(id,p.communityId);
    insist(row?.state==="held" && row.disposition_sha256===evidence,"recognition_catalog_changed_or_creator_conflict",409);
  }
  async disposition(p: AcceptedIntent, call: OriginalCall, matched: {id:string; evidence:string}|null) {
    insist(p.namespace===this.namespace,"recognition_namespace_mismatch",403);
    const id=reservationId(p), rid=matched?.id??recordingId(p), evidence=matched?.evidence??hashJson(JSON.parse(call.receipt_json!));
    insist(call.state==='received' && call.receipt_json,"recognition_original_unknown",409);
    const guard=`EXISTS(SELECT 1 FROM shared_recognition_original_gate g JOIN shared_recognition_catalog_revision c ON c.namespace=g.namespace
      WHERE g.namespace=? AND g.reservation_id=? AND c.revision=?)`;
    const live=!matched && await this.liveCreatorConflict(p,call);
    if(live) {
      const {kind,row:src,digest}=live;
      const proof=kind==="publication"
        ? `AND EXISTS(SELECT 1 FROM (${livePublication}) WHERE creator_key=? AND association_id=? AND publication_json=?)`
        : `AND EXISTS(SELECT 1 FROM (${liveProvisional}) WHERE creator_key=? AND reservation_id=? AND intent_sha256=?)`;
      const proofBinds=kind==="publication"
        ? [...priorBinds(p),src.creator_key,src.association_id,src.publication_json]
        : [...priorBinds(p),id,src.creator_key,src.reservation_id,src.intent_sha256];
      await this.database.batch([
        this.database.prepare(`UPDATE shared_recognition_reservations SET state='held',disposition_sha256=?
          WHERE reservation_id=? AND namespace=? AND community_id=? AND job_id=? AND intent_sha256=? AND intent_json=?
          AND state='identification_unknown' AND disposition_sha256 IS NULL AND recording_id IS NULL
          AND posting_json IS NULL AND publication_json IS NULL AND ${guard}
          AND EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND state='received'
            AND operation_id=? AND request_sha256=? AND receipt_json=? AND started_at=? AND catalog_revision=?)
          ${proof}`)
          .bind(digest,id,this.namespace,p.communityId,p.jobId,hashJson(p),canonical(p),this.namespace,id,call.catalog_revision,
            id,call.operation_id,call.request_sha256,call.receipt_json,call.started_at,call.catalog_revision,...proofBinds),
        this.give(id,"EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='held' AND disposition_sha256=?)",[id,digest]),
      ]);
      const row=await this.snapshot(id,p.communityId);
      insist(row?.state==="held" && row.disposition_sha256===digest,"recognition_catalog_changed_or_creator_conflict",409);
      return row;
    }
    const conflict=!matched && await this.creatorConflict(p,call);
    if(conflict) {
      const {prior,digest}=conflict;
      await this.database.batch([
        this.database.prepare(`UPDATE shared_recognition_reservations SET state='held',disposition_sha256=?
          WHERE reservation_id=? AND namespace=? AND community_id=? AND job_id=? AND intent_sha256=? AND intent_json=?
          AND state='identification_unknown' AND disposition_sha256 IS NULL AND recording_id IS NULL
          AND posting_json IS NULL AND publication_json IS NULL AND ${guard}
          AND EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND state='received'
            AND operation_id=? AND request_sha256=? AND receipt_json=? AND started_at=? AND catalog_revision=?)
          AND EXISTS(SELECT 1 FROM shared_recognition_recordings WHERE recording_id=? AND state='deleted')
          AND EXISTS(SELECT 1 FROM (${priorCreator}) WHERE creator_key=? AND association_id=? AND publication_json=?
            AND withdrawal=? AND proof=? AND deletion=? AND outcome=?)`)
          .bind(digest,id,this.namespace,p.communityId,p.jobId,hashJson(p),canonical(p),this.namespace,id,call.catalog_revision,
            id,call.operation_id,call.request_sha256,call.receipt_json,call.started_at,call.catalog_revision,rid,...priorBinds(p),
            prior.creator_key,prior.association_id,prior.publication_json,prior.withdrawal,prior.proof,prior.deletion,prior.outcome),
        this.give(id,"EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='held' AND disposition_sha256=?)",[id,digest]),
      ]);
      const row=await this.snapshot(id,p.communityId);
      insist(row?.state==="held" && row.disposition_sha256===digest,"recognition_catalog_changed_or_creator_conflict",409);
      return row;
    }
    await this.database.batch([
      // The same audio from another creator. It is free once every song that had
      // it has ended and none was ever public; a public one keeps its place.
      this.database.prepare(`UPDATE shared_recognition_recordings SET creator_key=? WHERE ?=0 AND recording_id=? AND namespace=? AND creator_key<>?
        AND audio_sha256=? AND audio_bytes=? AND state='deleted' AND ${guard}
        AND NOT EXISTS(SELECT 1 FROM shared_recognition_publications e WHERE e.recording_id=shared_recognition_recordings.recording_id)
        AND NOT EXISTS(SELECT 1 FROM shared_recognition_reservations e WHERE e.recording_id=shared_recognition_recordings.recording_id AND e.state NOT IN ('held','cancelled'))`)
        .bind(p.creatorKey,matched?1:0,rid,p.namespace,p.creatorKey,p.audioSha256,p.audioBytes,p.namespace,id,call.catalog_revision),
      this.database.prepare(`INSERT INTO shared_recognition_recordings(recording_id,namespace,creator_key,audio_sha256,audio_bytes,state)
        SELECT ?,?,?,?,?,'pending' WHERE ?=0 AND ${guard} ON CONFLICT DO NOTHING`)
        .bind(rid,p.namespace,p.creatorKey,p.audioSha256,p.audioBytes,matched?1:0,p.namespace,id,call.catalog_revision),
      this.database.prepare(`UPDATE shared_recognition_reservations SET recording_id=?,disposition_sha256=?,state='enrollment_pending'
        WHERE reservation_id=? AND state='identification_unknown' AND ${guard}
        AND EXISTS(SELECT 1 FROM shared_recognition_recordings r WHERE r.recording_id=? AND r.namespace=? AND r.creator_key=?
          AND ((?=1 AND r.state='ready' AND (EXISTS(SELECT 1 FROM shared_recognition_publications source WHERE source.recording_id=r.recording_id AND source.state='active')
            OR EXISTS(SELECT 1 FROM shared_recognition_reservations source WHERE source.recording_id=r.recording_id AND source.state IN ('enrollment_pending','ready','committing'))))
            OR (?=0 AND r.state IN ('pending','deleted'))))`) 
        .bind(rid,evidence,id,p.namespace,id,call.catalog_revision,rid,p.namespace,p.creatorKey,matched?1:0,matched?1:0),
      // A terminal confirmed deletion may be enrolled under a NEW accepted intent.
      // Canonical identity, attempts and every prior event remain; unknown states
      // can never take this path. This is not an expiry or a journal reset.
      this.database.prepare(`UPDATE shared_recognition_recordings SET state='pending',provider_file_id=NULL,provider_match_id=NULL
        WHERE recording_id=? AND namespace=? AND state='deleted' AND creator_key=? AND audio_sha256=? AND audio_bytes=?
        AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='enrollment_pending' AND recording_id=?)`)
        .bind(rid,p.namespace,p.creatorKey,p.audioSha256,p.audioBytes,id,rid),
      this.database.prepare(`UPDATE shared_recognition_catalog_revision SET revision=revision+1 WHERE namespace=? AND EXISTS(
        SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state='enrollment_pending' AND recording_id=?)`)
        .bind(p.namespace,id,rid),
    ]);
    const row=await this.snapshot(id,p.communityId);
    insist(row?.recording_id===rid,"recognition_catalog_changed_or_creator_conflict",409);
    return row;
  }
  async refreshReady(id: string, community: string) {
    await this.database.batch([
      this.database.prepare(`UPDATE shared_recognition_reservations SET state='ready' WHERE reservation_id=? AND namespace=? AND community_id=? AND state='enrollment_pending'
        AND EXISTS(SELECT 1 FROM shared_recognition_recordings r WHERE r.recording_id=shared_recognition_reservations.recording_id AND r.state='ready')`).bind(id,this.namespace,community),
      this.database.prepare(`UPDATE shared_recognition_original_gate SET reservation_id=NULL WHERE namespace=? AND reservation_id=?
        AND EXISTS(SELECT 1 FROM shared_recognition_reservations WHERE reservation_id=? AND state IN ('ready','committing','committed'))`).bind(this.namespace,id,id),
    ]);
    return this.snapshot(id,community);
  }
  async bind(id: string, community: string, posting: PostingBinding) {
    const json=canonical(posting);
    await this.database.prepare(`UPDATE shared_recognition_reservations SET state='committing',posting_json=?
      WHERE reservation_id=? AND namespace=? AND community_id=? AND state IN ('ready','committing') AND (posting_json IS NULL OR posting_json=?)
      AND EXISTS(SELECT 1 FROM shared_recognition_recordings r WHERE r.recording_id=shared_recognition_reservations.recording_id AND r.state='ready')`)
      .bind(json,id,this.namespace,community,json).run();
    const row=await this.snapshot(id,community);
    insist(row?.state==='committing' && row.posting_json===json,"recognition_posting_binding_conflict",409);
    return row;
  }
  /** Actual canonical chain receipt is verified by the caller. Promotion and
   * dropping provisional ownership are atomic; no last-reference gap. */
  async promote(p: AcceptedIntent, posting: PostingBinding, input: VerifiedPublication) {
    const publication=verifiedPublication(input), id=reservationId(p), json=canonical(publication);
    insist(publication.namespace===p.namespace && publication.communityId===p.communityId && publication.postId===p.postId &&
      publication.publicationRevision===p.publicationRevision && publication.configurationRevision===p.configurationRevision &&
      publication.creatorKey===p.creatorKey && publication.audioSha256===p.audioSha256 && publication.audioBytes===p.audioBytes &&
      publication.termsSha256===p.termsSha256 && publication.termsRevision===p.termsRevision && publication.allowsDerivatives===p.allowsDerivatives,
      "recognition_promotion_facts_changed",409);
    await this.database.batch([
      this.database.prepare(`INSERT INTO shared_recognition_publications(association_id,recording_id,namespace,community_id,post_id,publication_revision,publication_json,match_evidence_sha256,state)
        SELECT ?,recording_id,namespace,community_id,?,?,?,CASE WHEN json_extract(intent_json,'$.audioSha256')<>(SELECT audio_sha256 FROM shared_recognition_recordings WHERE recording_id=p.recording_id) THEN disposition_sha256 ELSE NULL END,'active'
        FROM shared_recognition_reservations p WHERE reservation_id=? AND posting_json=? AND state IN ('committing','committed') ON CONFLICT DO NOTHING`)
        .bind(associationId(publication),p.postId,p.publicationRevision,json,id,canonical(posting)),
      this.database.prepare(`UPDATE shared_recognition_reservations SET state='committed',publication_json=? WHERE reservation_id=? AND posting_json=? AND state IN ('committing','committed')
        AND EXISTS(SELECT 1 FROM shared_recognition_publications WHERE association_id=? AND publication_json=? AND state='active')`)
        .bind(json,id,canonical(posting),associationId(publication),json),
    ]);
    const row=await this.snapshot(id,p.communityId);
    insist(row?.state==='committed' && row.publication_json===json,"recognition_promotion_pending",409);
    return row;
  }
  /** Its community has ended this song. Binding a post and cancelling exclude
   * each other in this row, so a cancelled song can never be posted. A request
   * whose outcome is unknown is settled first, and a failed recording ends its
   * song here by itself. A song that has ended already stays as it is. */
  async cancel(p: AcceptedIntent, evidence: string) {
    const id=reservationId(p);
    await this.database.prepare(`UPDATE shared_recognition_reservations SET state='cancelled',disposition_sha256=?
      WHERE reservation_id=? AND posting_json IS NULL AND state IN ('queued','identification_unknown','ready','enrollment_pending')
      AND (recording_id IS NULL OR EXISTS(SELECT 1 FROM shared_recognition_recordings r WHERE r.recording_id=shared_recognition_reservations.recording_id
        AND r.state NOT IN ('upload_unknown','verification_unknown','failed')))
      AND NOT EXISTS(SELECT 1 FROM shared_recognition_original_calls WHERE reservation_id=? AND state='unknown')`)
      .bind(evidence,id,id).run();
    insist(["cancelled","held"].includes((await this.snapshot(id,p.communityId))?.state??""),"recognition_effect_unresolved",409);
  }
}
