import type { PrivateKeyAccount } from "viem/accounts";
import { canonical, CommunityError, exact, hashJson, insist, integer, jsonBody, object, text } from "../packages/community/common.ts";
import { authorizeRecognitionRequest, recognitionAuthority, type RecognitionAuthority, type RecognitionAction } from "../packages/recognition/authorization.ts";
import { acceptedIntent, recognitionProfile, reservationId, type AcceptedIntent, type PostingBinding, type RecognitionProfile } from "../packages/recognition/intent.ts";
import { RECOGNITION_QUOTA_MAXIMUM } from "../packages/recognition/effect-budget.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { DAILY_SONGS, ReservationStore, type ReservationSnapshot } from "../packages/recognition/reservation-store.ts";
import {ENOUGH_HEADER,ENOUGH_IDENTIFIED,ORIGINAL_UNRESOLVED, signReservation, type ReservationReceipt} from "../packages/recognition/reservation-receipt.ts";
import { LOOKUP_REPEAT_DELAYS_MS, lookupRepeat, NO_ANSWER, originalDisposition, type OriginalIdentification } from "../packages/recognition/original-identification.ts";
import { ABANDONED_AFTER_MS, refuseUnresolved, UNANSWERED_AFTER_MS } from "../packages/recognition/operator-recovery.ts";
import { isOfCommunity, ofCommunity } from "../packages/recognition/provider-answers.ts";
import { endFailedEnrollment } from "../packages/recognition/failed-enrollment.ts";
import { logGateAlert, type RecognitionGateAlertSink } from "../packages/recognition/gate-watch.ts";
import type { VerifiedPublication } from "../packages/recognition/model.ts";
import { noteRecognitionFailure, recognitionFailureEvent, recognitionReservationTimingEvent, reportRecognitionFailure, reportRecognitionReservationTiming, type RecognitionFailureSink, type RecognitionFailureStage, type RecognitionReservationTimingSink } from "../packages/recognition/failure-diagnostics.ts";
import type { CanonicalAttemptObserver } from "../packages/recognition/canonical-community.ts";

export const RESERVATION_REQUEST_BUDGET_MS = 24_000;
export const RESERVATION_HEAVY_WRITE_BUDGET_MS = 20_000;
/** How long a status question about a song that is still being recognized is
 * held, so that it is answered when the song is ready rather than at the
 * community's next question. A community delivers its jobs one after another
 * and gives up on an answer after 30 seconds, so this stays short. */
export const STATUS_HOLD_MS = 8_000;
const STATUS_LOOK_MS = 1_000;
/** Recognition is still under way: the answer "not yet" permits nothing. */
const underWay=(r:Pick<ReservationSnapshot,"state">)=>r.state==='queued'||r.state==='identification_unknown'||r.state==='enrollment_pending';

export interface ReservationAttempt {
  readonly publicationVerifiesPosting?:true;
  readonly authority:RecognitionAuthority;
  verifyIntent(jobId:string):Promise<AcceptedIntent>;
  verifyPosting(intent:AcceptedIntent,posting:unknown):Promise<PostingBinding>;
  verifyPublication(intent:AcceptedIntent,posting:PostingBinding):Promise<VerifiedPublication>;
  /** Full uncached authority recheck (installation, admission, pinned chain
   * configuration and profile) verifying authority matches opening state. */
  verifyFreshAuthority():Promise<void>;
  /** A verified owner window superseded by a current non-overlapping grant. */
  retiredOwnerWindow?(intent:AcceptedIntent):boolean;
  /** Optional attempt-scoped original identification runner for queue execution. */
  original?:OriginalIdentification;
}
/** Canonical private read ports; never deserialize facts asserted by a publisher.
 * verifyPublication must observe the actual successful receipt and exact post.
 * recover is retained journal access only, never a second paid identification. */
export interface SharedReservationPorts {
  db:D1Database; profile:RecognitionProfile; signer:PrivateKeyAccount;
  loadAuthority(communityId:string):Promise<RecognitionAuthority|null>;
  beginAttempt?(communityId:string,observer?:CanonicalAttemptObserver):Promise<ReservationAttempt|null>;
  verifyIntent(authority:RecognitionAuthority,jobId:string):Promise<AcceptedIntent>;
  verifyPosting(authority:RecognitionAuthority,intent:AcceptedIntent,posting:unknown):Promise<PostingBinding>;
  verifyPublication(authority:RecognitionAuthority,intent:AcceptedIntent,posting:PostingBinding):Promise<VerifiedPublication>;
  original:OriginalIdentification;
  quotas:{service:number;community:number};
  /** New songs each community may have looked up in 24 hours. */
  dailySongs?:number;
  wake(reservationId:string):Promise<void>;
  wakeRecording(recordingId:string):Promise<void>;
  now?:()=>number;
  /** Soft request deadline checked before external awaits prior to D1 writes. */
  requestBudgetMs?:number;
  /** Overrides STATUS_HOLD_MS; zero answers at once. */
  statusHoldMs?:number;
  /** Allowlisted failure events; defaults to one JSON line on console.error. */
  diagnostics?:RecognitionFailureSink;
  /** Allowlisted per-request timing events; defaults to one JSON line on console.info. */
  timingDiagnostics?:RecognitionReservationTimingSink;
  /** One redacted line for each song the service ends by itself. */
  gateAlerts?:RecognitionGateAlertSink;
}
/** Songs woken each minute, and how many of them may be repeated lookups. A
 * repeat that is stopped before sending stays due, so one community must not
 * fill the minute with them. */
const WOKEN=20, WOKEN_REPEATS=5, WOKEN_REPEATS_PER_COMMUNITY=2;
export const reservationActions:ReadonlyMap<string,RecognitionAction>=new Map<string,RecognitionAction>([
  ["/v1/reservations", "intent_reserve"],
  ["/v1/reservations/status", "intent_status"],
  ["/v1/reservations/bind", "intent_bind"],
  ["/v1/reservations/commit", "intent_commit"],
  ["/v1/reservations/cancel", "intent_cancel"],
]);
// Only a publication that proves both facts can replace the opening intent
// and posting questions. Any mismatch takes the ordinary live path, including
// a concurrent promotion between the job and reservation snapshots.
async function boundCommit(s:ReservationStore,attempt:ReservationAttempt|null,a:RecognitionAuthority,jobId:string,claim:unknown) {
  if(attempt?.publicationVerifiesPosting!==true||!claim||typeof claim!=="object"||Array.isArray(claim)) return null;
  const row=await s.database.withSession("first-primary").prepare(`SELECT p.*,r.state AS recording_state,c.revision AS catalog_revision
    FROM shared_recognition_reservations p JOIN shared_recognition_recordings r ON r.recording_id=p.recording_id AND r.namespace=p.namespace
    JOIN shared_recognition_catalog_revision c ON c.namespace=p.namespace WHERE p.job_id=? AND p.namespace=? AND p.community_id=?`)
    .bind(jobId,a.namespace,a.communityId).first<ReservationSnapshot>();
  if(row?.state!=="committing"||row.recording_state!=="ready"||!row.posting_json||canonical(claim)!==row.posting_json) return null;
  // Keep the parser import local to recognition. Publishing shares the
  // configuration reader and pins its entire module initialization order.
  const { canonicalPostingBinding }=await import("../packages/recognition/canonical-chain.ts");
  let intent:AcceptedIntent,posting:PostingBinding;
  try {
    intent=acceptedIntent(JSON.parse(row.intent_json));
    posting=canonicalPostingBinding(claim);
  } catch { return null; }
  if(canonical(posting)!==row.posting_json||canonical(intent)!==row.intent_json||hashJson(intent)!==row.intent_sha256||
    intent.jobId!==jobId||intent.communityId!==a.communityId||intent.communityOrigin!==a.communityOrigin||
    intent.configurationRevision!==a.configurationRevision||intent.namespace!==a.namespace||intent.profileSha256!==a.profileSha256||
    reservationId(intent)!==row.reservation_id) return null;
  const snapshot=await s.snapshot(row.reservation_id,a.communityId);
  return snapshot&&canonical(snapshot)===canonical(row)?{intent,posting,snapshot}:null;
}

export function sharedReservationService(ports:SharedReservationPorts) {
  const profile=recognitionProfile(ports.profile), now=ports.now??Date.now,
    store=()=>new ReservationStore(ports.db,profile.namespace);
  insist(ports.signer.address.toLowerCase()===profile.signer,"recognition_signing_pin_mismatch",503);
  integer(ports.quotas.service,1,RECOGNITION_QUOTA_MAXIMUM);integer(ports.quotas.community,1,RECOGNITION_QUOTA_MAXIMUM);
  const dailySongs=integer(ports.dailySongs??DAILY_SONGS,1,1000000);
  const validateAuthority=(loaded:RecognitionAuthority|null)=>{
    const a=loaded?recognitionAuthority(loaded):null;
    insist(a?.enabled&&a.namespace===profile.namespace&&a.profileSha256===profile.sha256,"recognition_pairing_changed",403);return a;
  };
  const authority=async(id:string)=>validateAuthority(await ports.loadAuthority(id));
  const fresh=async(a:RecognitionAuthority,p:AcceptedIntent)=>{
    insist(canonical(await authority(a.communityId))===canonical(a),"recognition_pairing_changed",403);
    insist(canonical(acceptedIntent(await ports.verifyIntent(a,p.jobId)))===canonical(p),"recognition_intent_changed",403);
    insist(canonical(await authority(a.communityId))===canonical(a),"recognition_pairing_changed",403);
  };
  /** Ends the song if its lookup or its enrollment can no longer be finished. */
  const refused=async(s:ReservationStore,r:ReservationSnapshot)=>{
    const done=r.state==='enrollment_pending'?await endFailedEnrollment(ports.db,profile.namespace,r.reservation_id,now())
      :await refuseUnresolved(ports.db,r,await s.call(r.reservation_id),r.catalog_revision,now());
    if(!done) return false;
    try {(ports.gateAlerts??logGateAlert)({event:"recognition_gate_alert",reservationId:r.reservation_id,status:"refused",reason:done.reason,heldMs:done.ageMs});}
    catch { /* The saved refusal stands without its log line. */ }
    return true;
  };
  const run=async(id:string,claimedCommunity?:string)=>{
    // Coarse stage for diagnostics only; the identification adapter marks its
    // finer stages (freshness through receipt_persistence) on the error itself.
    let stage:RecognitionFailureStage='reservation_load',operationId:string|undefined;
    try {
    const owned=await ports.db.withSession("first-primary").prepare("SELECT community_id FROM shared_recognition_reservations WHERE reservation_id=? AND namespace=?").bind(id,profile.namespace).first<{community_id:string}>();
    insist(owned && (!claimedCommunity || claimedCommunity===owned.community_id),"recognition_reservation_not_found",404);
    const community=owned.community_id;
    const s=store(),r=await s.snapshot(id,community);
    insist(r,"recognition_reservation_not_found",404);
    if(r.state==='held') return 'held';
    const p=acceptedIntent(JSON.parse(r.intent_json));
    // What this database alone decides comes first: a community that cannot be
    // reached, or an ended permission, must hold up nobody else.
    if(r.state==='queued') {
      await s.yieldUndispatched(p);
      // Over its number of a day the song only waits, and costs nothing.
      if(!await s.roomToday(id,dailySongs,now())) return "catalog_pending";
    }
    else if(r.state==='identification_unknown') {
      let saved=await s.call(id);
      if(saved?.state==='unknown'&&now()-saved.started_at>=UNANSWERED_AFTER_MS) {
        await s.received(id,saved.operation_id,NO_ANSWER,now());
        saved=await s.call(id);
      }
      if(await refused(s,r)) return 'held';
      const again=saved?lookupRepeat(saved,now(),r.catalog_revision):null;
      if(saved&&again&&again.kind!=='none') await s.yieldWaiting(id,saved);
      if(again?.kind==='waiting') return "catalog_pending";
      if(again?.kind==='due') await s.requireOpen(id);
    } else if(r.state==='enrollment_pending'&&r.recording_state==='failed'&&await refused(s,r)) {
      // Its file goes next: until then no other song is identified.
      await ports.wakeRecording(r.recording_id!);
      return 'held';
    }
    const {attempt,a}=await ofCommunity(async()=>{
      const attempt=ports.beginAttempt?await ports.beginAttempt(community):null;
      return {attempt,a:attempt?validateAuthority(attempt.authority):await authority(community)};
    });
    const verifyIntentAndAuthority=()=>ofCommunity(async()=>{
      if(attempt) {
        insist(canonical(acceptedIntent(await attempt.verifyIntent(p.jobId)))===canonical(p),"recognition_intent_changed",403);
        await attempt.verifyFreshAuthority();
      } else {
        await fresh(a,p);
      }
    });
    // Before the provider: the site proves the intent within its authorization,
    // and the final check asks for it again. The pairing is this service's own.
    const beforeProvider=async(check:'freshness'|'final')=>{
      if(attempt&&check==='freshness') await attempt.verifyFreshAuthority();
      else await verifyIntentAndAuthority();
    };
    let refreshedBeforeReady=false;
    // Any other state goes straight to the live question before refreshReady.
    if(r.state==='queued'||r.state==='identification_unknown') {
      await ofCommunity(async()=>{
        if(attempt) insist(canonical(acceptedIntent(await attempt.verifyIntent(p.jobId)))===canonical(p),"recognition_intent_changed",403);
        else await fresh(a,p);
      });
      stage='journal_begin';
      let call=await s.call(id);operationId=call?.operation_id;
      if(!call) {
        // A retired job must never acquire the namespace again. Verify both
        // intent and current authority before yielding a provably unsent job.
        if(r.state==='queued' && attempt?.retiredOwnerWindow?.(p)) {
          await verifyIntentAndAuthority();
          insist(attempt.retiredOwnerWindow(p),"recognition_pairing_changed",403);
          await s.yieldUndispatched(p);
          throw new CommunityError("owner_authorization_outside_window",403);
        }
        const start=await s.begin(p,ports.quotas).catch(async error=>{
          // The last wake for the older job may have run before renewal.
          // Only a verified successor can yield its own community's fence.
          if(!(error instanceof CommunityError) || error.code!=="recognition_catalog_pending" ||
            r.state!=="queued" || !attempt?.retiredOwnerWindow) throw error;
          const old=await s.queuedBlocker(p);
          if(!old) throw error;
          try {
            const verified=acceptedIntent(await attempt.verifyIntent(old.jobId));
            if(canonical(verified)!==canonical(old)) throw error;
            await verifyIntentAndAuthority();
          } catch { throw error; }
          if(!attempt.retiredOwnerWindow(old) || attempt.retiredOwnerWindow(p) ||
            !await s.yieldUndispatched(old)) throw error;
          return s.begin(p,ports.quotas);
        });
        operationId=start.operation_id;
        stage='identification';
        // The adapter journals the call through dispatch() after the final
        // checks, just before it sends. A failure before that sends nothing and
        // leaves this reservation queued for the next run under the same
        // operation. After it, only a failure to arm the deadline (before the
        // transport call) releases the journal; anything else stays unknown.
        await (attempt?.original??ports.original).identify(p,start.operation_id,receipt=>s.received(id,start.operation_id,receipt,now()),async check=>{
          // Accepted gap: if the permission is replaced between this check and
          // dispatch() while the gate is free, this song can still send its one
          // lookup. It is read-only, already charged to this song, never sent
          // twice, and publishing needs a valid permission of its own.
          await beforeProvider(check);
          insist(!(await s.call(id)),"recognition_original_journal_changed",409);
        },{dispatching:()=>s.dispatch(id,start.operation_id,start.request_sha256,now(),dailySongs),release:()=>s.release(id,start.operation_id)});
        call=await s.call(id);
        insist(call?.operation_id===start.operation_id,"recognition_original_journal_changed",409);
      }
      const at=now(),again=lookupRepeat(call,at,r.catalog_revision);
      if(again.kind==='waiting') return "catalog_pending";
      insist(again.kind!=='exhausted',"recognition_original_unavailable",409);
      if(again.kind==='due') {
        stage='identification';
        // The same operation, authorization and charges as the first send.
        const operation=call.operation_id,before=canonical(call),repeat=s.repeat(id,call,again.attempts,at);
        await (attempt?.original??ports.original).identify(p,call.operation_id,receipt=>s.received(id,operation,receipt,now()),async check=>{
          await beforeProvider(check);
          insist(canonical(await s.call(id))===before,"recognition_original_journal_changed",409);
        },{dispatching:repeat.dispatching,release:repeat.release});
        call=await s.call(id);
        insist(call,"recognition_original_journal_changed",409);
      }
      if(await refused(s,(await s.snapshot(id,community))??r)) return 'held';
      stage='journal_recovery';
      if(call.state==='unknown') {
        const recovered=await (attempt?.original??ports.original).recover(call.operation_id);
        if(recovered) await s.received(id,call.operation_id,recovered,now());
      }
      call=await s.call(id);
      if(call?.state!=='received'||!call.receipt_json)
        return (await s.snapshot(id,community))?.state==='held'?"held":"catalog_pending";
      stage='disposition';
      const matched=await originalDisposition(new RecognitionStore(ports.db,profile.namespace,now),p,JSON.parse(call.receipt_json));
      await verifyIntentAndAuthority();
      if(matched==="music_match") {
        await s.refuseMusic(p,call);
        return "held";
      }
      refreshedBeforeReady=true;
      const enrolled=await s.disposition(p,call,matched);
      if(enrolled.state==="held") return "held";
      if(enrolled.recording_id) await ports.wakeRecording(enrolled.recording_id);
      // A new recording has its upload still to come, so nothing can be ready.
      if(enrolled.recording_state!=='ready') return "catalog_pending";
    }
    stage='ready_refresh';
    if(attempt && refreshedBeforeReady) await ofCommunity(()=>attempt.verifyFreshAuthority());
    else await verifyIntentAndAuthority();
    const current=await s.refreshReady(id,community);
    return current?.state==='ready'?"ready":"catalog_pending";
    } catch(error) {
      // It must not hold up the others while its community stays away.
      if(isOfCommunity(error)) await store().yieldAway(id,now()).catch(()=>{});
      noteRecognitionFailure(error,{stage,reservationId:id,operationId});throw error;
    }
  };
  return {
    run,
    async fetch(request:Request) {
      const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{"cache-control":"no-store"}});
      const started=now();
      let action:RecognitionAction|undefined,stage:RecognitionFailureStage='request_authorization',reservation:string|undefined,writeStarted=false;
      let configReads=0,configReadMs=0,hostCalls=0,hostCallMs=0;
      const stages={authMs:0,intentMs:0,verifyMs:0,preWriteMs:0,writeMs:0,signMs:0,fenceMs:0};
      const observer:CanonicalAttemptObserver={
        onConfigurationRead(durationMs) { configReads++; configReadMs+=Math.max(0,durationMs); },
        onHostCall(_action,durationMs) { hostCalls++; hostCallMs+=Math.max(0,durationMs); },
      };
      const measure=async<T>(key:keyof typeof stages,fn:()=>Promise<T>):Promise<T>=>{
        const t0=now();
        try { return await fn(); }
        finally { stages[key]+=Math.max(0,now()-t0); }
      };
      const checkBudget=()=>{
        const budgetMs=ports.requestBudgetMs??(action==='intent_bind'||action==='intent_commit'?RESERVATION_HEAVY_WRITE_BUDGET_MS:RESERVATION_REQUEST_BUDGET_MS);
        if(!writeStarted) insist(now()-started<budgetMs,"recognition_request_deadline_exceeded",503);
      };
      const emitTiming=(outcome:"ok"|"error",status:number,error?:unknown)=>{
        if(!action) return;
        reportRecognitionReservationTiming(ports.timingDiagnostics,()=>recognitionReservationTimingEvent({
          action:action!,reservationId:reservation,outcome,status,elapsedMs:now()-started,
          configReads,configReadMs,hostCalls,hostCallMs,stages,error,
        }));
      };
      try {
        const url=new URL(request.url);
        action = reservationActions.get(url.pathname);
        insist(url.origin===profile.origin&&!url.search&&request.method==='POST'&&action,"not_found",404);
        const wire=await jsonBody(request,64*1024), wireHash=hashJson(wire),s=store();
        let attempt:ReservationAttempt|null=null;
        const loadAttemptAuthority=async(communityId:string)=>{
          checkBudget();
          if(!ports.beginAttempt) return ports.loadAuthority(communityId);
          const opened=await ports.beginAttempt(communityId,observer);
          if(!opened) return null;
          const validated=validateAuthority(opened.authority);
          attempt=opened;
          return validated;
        };
        const auth=await measure('authMs',()=>authorizeRecognitionRequest(ports.db.withSession('first-primary'),wire,action!,profile.namespace,profile.sha256,profile.origin,loadAttemptAuthority,()=>Math.floor(now()/1000))),
          a=auth.authority,body=auth.body;
        const readIntent=(jobId:string)=>{checkBudget();return attempt?attempt.verifyIntent(jobId):ports.verifyIntent(a,jobId);};
        const readPosting=(intent:AcceptedIntent,posting:unknown)=>{checkBudget();return attempt?attempt.verifyPosting(intent,posting):ports.verifyPosting(a,intent,posting);};
        const readPublication=(intent:AcceptedIntent,posting:PostingBinding)=>{checkBudget();return attempt?attempt.verifyPublication(intent,posting):ports.verifyPublication(a,intent,posting);};
        const verifyFreshAuthority=async()=>{
          checkBudget();
          if(attempt) await attempt.verifyFreshAuthority();
          else insist(canonical(await authority(a.communityId))===canonical(a),"recognition_pairing_changed",403);
        };
        const verifyFreshIntentAndAuthority=async(p:AcceptedIntent)=>{
          if(attempt) {
            checkBudget();
            insist(canonical(acceptedIntent(await attempt.verifyIntent(p.jobId)))===canonical(p),"recognition_intent_changed",403);
            checkBudget();
            await attempt.verifyFreshAuthority();
          } else {
            checkBudget();
            await fresh(a,p);
          }
        };
        const cancelling=action==='intent_cancel';
        exact(body,["jobId",...(action==='intent_bind'||action==='intent_commit'?["posting"]:[]),...(cancelling&&"intent" in body?["intent"]:[])]);
        stage='intent_read';
        // Once a song is ready, its stored intent stands in for the first of two
        // equal questions to the community. The receipt fence still asks the last
        // one, for exactly this intent, and until then nothing is written. A bind
        // compares it with the live one in the posting and again before its write.
        const jobId=text(body.jobId,128),
          bound=action==='intent_commit'?await boundCommit(s,attempt,a,jobId,body.posting):null,
          stored=action==='intent_status'||action==='intent_bind'?await s.pastRecognition(a.communityId,jobId):null,
          past=action==='intent_bind'&&stored?.state==='committed'?null:stored;
        // A site no longer answers for a song it has ended. Its publisher signed
        // this request, and the intent is the one that was accepted here.
        const ended=cancelling?await s.acceptedJob(a.communityId,jobId)??("intent" in body?acceptedIntent(body.intent):null):null;
        insist(!cancelling||ended,"recognition_reservation_not_found",404);
        const p=ended??bound?.intent??acceptedIntent(past?JSON.parse(past.intent_json):await measure('intentMs',()=>readIntent(jobId)));
        insist(!cancelling||p.jobId===jobId,"recognition_reservation_conflict",409);
        insist(p.communityId===a.communityId&&p.communityOrigin===a.communityOrigin&&
          (cancelling?p.configurationRevision<=a.configurationRevision:p.configurationRevision===a.configurationRevision)&&
          p.namespace===profile.namespace&&p.profileSha256===profile.sha256,"recognition_intent_scope_mismatch",403);
        const id=reservationId(p);reservation=id;
        insist(!past||(past.reservation_id===id&&p.jobId===jobId),"recognition_reservation_conflict",409);
        let r:ReservationSnapshot|null, freshlyPromoted=false;
        if(action==='intent_reserve') {
          stage='freshness';
          await measure('preWriteMs',verifyFreshAuthority);
          stage='reservation_write';
          writeStarted=true;
          r=await measure('writeMs',async()=>{const accepted=await s.accept(p);await ports.wake(id);return accepted;});
        } else {stage='reservation_read';r=bound?.snapshot??await s.snapshot(id,a.communityId);}
        if((action==='intent_status'||cancelling)&&!r) {
          // A joined snapshot can disappear while a reservation still exists.
          // Check both original unique identities directly on a fresh primary.
          const absent=async()=>await ports.db.withSession('first-primary').prepare(`SELECT reservation_id FROM shared_recognition_reservations
            WHERE reservation_id=? OR (namespace=? AND community_id=? AND job_id=?) LIMIT 1`)
            .bind(id,profile.namespace,a.communityId,p.jobId).first()===null;
          insist(await absent(),"recognition_reservation_conflict",409);
          const issuedAt=Math.floor(now()/1000),payload:ReservationReceipt={
            schema:'pirate.recognition-reservation-receipt/1',purpose:'reservation_absent',
            namespace:profile.namespace,profileSha256:profile.sha256,communityId:a.communityId,
            configurationRevision:a.configurationRevision,requestSha256:wireHash,intentSha256:hashJson(p),reservationId:id,
            recordingId:null,state:'absent',recordingState:null,postingSha256:null,publicationSha256:null,
            issuedAt,expiresAt:Math.min(issuedAt+60,auth.authorization.expiresAt),
          };
          stage='receipt_signing';
          const receipt=await measure('signMs',()=>signReservation(ports.signer,payload));
          stage='receipt_fence';
          await measure('fenceMs',async()=>{
            await (cancelling?verifyFreshAuthority():verifyFreshIntentAndAuthority(p));
            insist(await absent()&&payload.expiresAt>Math.floor(now()/1000),"recognition_reservation_changed",409);
          });
          emitTiming('ok',200);
          return reply({receipt});
        }
        insist(r?.intent_json===canonical(p),"recognition_reservation_conflict",409);
        if(action==='intent_bind'||action==='intent_commit') {
          stage='posting_verify';
          const posting=bound?.posting??await measure('verifyMs',()=>readPosting(p,body.posting));
          if(action==='intent_bind') {
            stage='freshness';
            await measure('preWriteMs',()=>verifyFreshIntentAndAuthority(p));
            stage='reservation_write';
            writeStarted=true;
            r=await measure('writeMs',()=>s.bind(id,a.communityId,posting));
          } else {
            insist(r.posting_json===canonical(posting),"recognition_posting_binding_conflict",409);
            stage='publication_verify';
            const publication=await measure('verifyMs',()=>readPublication(p,posting));
            stage='freshness';
            await measure('preWriteMs',()=>verifyFreshIntentAndAuthority(p));
            stage='reservation_write';
            // Fresh primary read after receipt/authority awaits, before atomic promotion.
            const fence=await s.snapshot(id,a.communityId);
            insist(fence?.posting_json===canonical(posting)&&fence.recording_state==='ready'&&
              (fence.state==='committing'||fence.state==='committed'),"recognition_promotion_changed",409);
            freshlyPromoted=fence.state==='committing';
            writeStarted=true;
            r=await measure('writeMs',()=>s.promote(p,posting,publication));
          }
        } else if(action==='intent_cancel') {
          stage='freshness';
          await measure('preWriteMs',verifyFreshAuthority);
          stage='reservation_write';
          writeStarted=true;
          r=await measure('writeMs',async()=>{
            await s.cancel(p,hashJson({cancelled:id,requestSha256:wireHash}));
            const next=await s.snapshot(id,a.communityId);
            if(next?.recording_id) await ports.wakeRecording(next.recording_id);
            return next;
          });
        } else if(!past) {
          stage='reservation_read';
          r=await s.refreshReady(id,a.communityId);
          const enough=request.headers.get(ENOUGH_HEADER)===ENOUGH_IDENTIFIED;
          if(action==='intent_status') for(let left=ports.statusHoldMs??STATUS_HOLD_MS;left>0&&r&&underWay(r)&&r.recording_state!=='failed'&&
            !(enough&&r.state==='enrollment_pending');left-=STATUS_LOOK_MS) {
            await new Promise(resolve=>setTimeout(resolve,Math.min(left,STATUS_LOOK_MS)));
            r=await s.snapshot(id,a.communityId);
            if(r?.state==='enrollment_pending'&&r.recording_state==='ready') r=await s.refreshReady(id,a.communityId);
          }
        }
        insist(r,"recognition_reservation_not_found",404);
        const state=await s.receiptState(p,r);
        // An operator refusal names no recording: this song never gained one, and
        // the same identity may later belong to another accepted song.
        const recording=state===ORIGINAL_UNRESOLVED?{recordingId:null,recordingState:null}:{recordingId:r.recording_id,recordingState:r.recording_state};
        const before=canonical(r),issuedAt=Math.floor(now()/1000),
          purpose:ReservationReceipt['purpose']=action==='intent_bind'?'posting_bound':action==='intent_commit'?'publication_promoted':'accepted_intent',
          payload:ReservationReceipt={schema:'pirate.recognition-reservation-receipt/1',purpose,namespace:profile.namespace,profileSha256:profile.sha256,
            communityId:a.communityId,configurationRevision:a.configurationRevision,requestSha256:wireHash,intentSha256:hashJson(p),reservationId:id,
            ...recording,state,postingSha256:r.posting_json?hashJson(JSON.parse(r.posting_json)):null,
            publicationSha256:r.publication_json?hashJson(JSON.parse(r.publication_json)):null,issuedAt,expiresAt:Math.min(issuedAt+60,auth.authorization.expiresAt)};
        stage='receipt_signing';
        const receipt=await measure('signMs',()=>signReservation(ports.signer,payload));
        if(r.state==='committed' && !freshlyPromoted) {
          insist(r.posting_json&&r.publication_json,"recognition_chain_receipt_missing",409);
          stage='publication_verify';
          const publication=await measure('fenceMs',()=>readPublication(p,JSON.parse(r.posting_json!)));
          insist(canonical(publication)===r.publication_json,"recognition_published_facts_changed",409);
        }
        stage='receipt_fence';
        // "Not yet" lets the community post nothing, so it needs no second proof,
        // and a song that has moved on meanwhile does not make it an error. An
        // identified song's files are stored on the pinner's own proof.
        if(!((action==='intent_status'||action==='intent_reserve')&&underWay(r))) await measure('fenceMs',async()=>{
          await (cancelling?verifyFreshAuthority():verifyFreshIntentAndAuthority(p));
          insist(canonical(await s.snapshot(id,a.communityId))===before&&payload.expiresAt>Math.floor(now()/1000),"recognition_reservation_changed",409);
        });
        const status=r.state==='committed'||r.state==='ready'||r.state==='committing'?200:202;
        emitTiming('ok',status);
        return reply({receipt},status);
      } catch(error) {
        const status=error instanceof CommunityError?error.status:503;
        reportRecognitionFailure(ports.diagnostics,()=>recognitionFailureEvent({event:'recognition_request_failure',action,reservationId:reservation,stage},error,now()-started));
        emitTiming('error',status,error);
        return reply({error:error instanceof CommunityError?error.code:'recognition_service_unavailable'},status);
      }
    },
    async recover() {
      // The song at the gate comes first: every other one waits for it. Then
      // songs that end, a few repeats that are due, and all others. Each list
      // starts at another place every minute, so none is passed over for good.
      const at=now(),minute=BigInt(Math.max(0,Math.floor(at/60_000)));
      const start=`0x${((minute*0x9e3779b97f4a7c15n)&0xffffffffffffffffn).toString(16).padStart(16,'0')}${'0'.repeat(48)}`,primary=ports.db.withSession('first-primary');
      const lookups=await primary.prepare(`SELECT r.reservation_id AS id,r.community_id AS community,c.state,c.started_at,
          COALESCE(CASE WHEN json_valid(c.receipt_json) THEN json_array_length(c.receipt_json,'$.attempts') END,0) AS repeats,
          COALESCE(CASE WHEN json_valid(c.receipt_json) THEN json_extract(c.receipt_json,'$.attempts[0].startedAt') END,c.started_at) AS since
        FROM shared_recognition_reservations r JOIN shared_recognition_original_calls c ON c.reservation_id=r.reservation_id
        WHERE r.namespace=? AND r.state='identification_unknown' ORDER BY r.reservation_id>=? DESC,r.reservation_id LIMIT 500`)
        .bind(profile.namespace,start).all<{id:string;community:string;state:string;started_at:number;repeats:number;since:number}>();
      const others=await primary.prepare(`SELECT reservation_id AS id,reservation_id IN (SELECT reservation_id FROM shared_recognition_original_gate WHERE namespace=?) AS holds
        FROM shared_recognition_reservations WHERE namespace=? AND (state='enrollment_pending'
          OR (state='queued' AND community_id NOT IN (${ReservationStore.fullToday}))
          OR (state IN ('queued','identification_unknown') AND reservation_id IN (SELECT reservation_id FROM shared_recognition_original_gate WHERE namespace=?)))
        ORDER BY holds DESC,state='enrollment_pending' DESC,reservation_id>=? DESC,reservation_id LIMIT ${WOKEN}`)
        .bind(profile.namespace,profile.namespace,...ReservationStore.fullTodayBinds(profile.namespace,dailySongs,at),profile.namespace,start).all<{id:string;holds:number}>();
      const ending:string[]=[],due:string[]=[],perCommunity=new Map<string,number>();
      for(const c of lookups.results) {
        const delay=LOOKUP_REPEAT_DELAYS_MS[c.repeats];
        if(c.state==='unknown'?at-c.started_at>=UNANSWERED_AFTER_MS:delay===undefined||at-c.since>=ABANDONED_AFTER_MS) ending.push(c.id);
        else if(c.state==='received'&&at-c.started_at>=delay!&&due.length<WOKEN_REPEATS) {
          const n=perCommunity.get(c.community)??0;
          if(n<WOKEN_REPEATS_PER_COMMUNITY) {due.push(c.id);perCommunity.set(c.community,n+1);}
        }
      }
      const holder=others.results.filter(r=>r.holds===1).map(r=>r.id);
      const order=new Set([...holder,...ending.slice(0,WOKEN_REPEATS),...due,...others.results.map(r=>r.id)]);
      for(const id of [...order].slice(0,WOKEN)) await ports.wake(id);
    },
  };
}
