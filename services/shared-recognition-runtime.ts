import { sha256 } from "viem";
import { ownerAuthorizationRecord } from "../packages/community/owner-authorization-typed-data.ts";
import { isWindowRetiredByActive, type ActiveGrantWindow } from "../packages/release/owner-grant.ts";
import type { PrivateKeyAccount } from "viem/accounts";
import { bytes32, canonical, hashJson, insist } from "../packages/community/common.ts";
import { readMp3Probe, readMp3FrameWindow } from "../packages/moderation/mp3-windows.ts";
import type { AcrCredentials } from "../packages/moderation/acrcloud.ts";
import type { ProviderDeadlineTimer, ProviderTransport } from "../packages/moderation/provider-http.ts";
import { acrCatalog } from "../packages/recognition/catalog-provider.ts";
import { catalogVerification, verificationFromReceipt } from "../packages/recognition/verification.ts";
import { originalIdentification } from "../packages/recognition/original-identification.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { recognitionEffectBudget } from "../packages/recognition/effect-budget.ts";
import { recognitionAuthority } from "../packages/recognition/authorization.ts";
import { recognitionProfile, type AcceptedIntent, type RecognitionProfile } from "../packages/recognition/intent.ts";
import type { ReservationAttempt } from "./shared-recognition-reservations.ts";
import type { CanonicalIntentPorts, RecognitionWindow } from "../packages/recognition/canonical-intent.ts";
import { canonicalCommunity, type CanonicalAttemptObserver, type CanonicalCommunity } from "../packages/recognition/canonical-community.ts";
import { validateProviderBinding, type ManagedCatalogBinding } from "../packages/recognition/provider-binding.ts";
import type { Recording, VerifiedPublication } from "../packages/recognition/model.ts";
import type { EnrollmentResult } from "../packages/recognition/worker.ts";
import { sharedRecognitionService } from "./shared-recognition.ts";
import { isHostTimeout, recognitionFailureEvent, reportRecognitionFailure, type RecognitionFailureSink, type RecognitionReservationTimingSink, type RecognitionTimingSink } from "../packages/recognition/failure-diagnostics.ts";
import { watchGate, watchWaiting, type RecognitionGateAlertSink } from "../packages/recognition/gate-watch.ts";
import { atStage } from "../packages/moderation/failure-stage.ts";
import { hostTimeoutRetryDelay, quickCheckDelay, type RecognitionWake } from "../packages/recognition/wake.ts";

export type { RecognitionWake } from "../packages/recognition/wake.ts";
/** Managed composition. A private canonical registry and credentials are required;
 * a community receives only RecognitionProfile and its own publisher identity. */
export interface SharedRecognitionRuntimeInputs {
  db:D1Database; profile:RecognitionProfile; signer:PrivateKeyAccount;
  binding:ManagedCatalogBinding; credentials:AcrCredentials; catalogToken:string;
  communities:ReadonlyMap<string,CanonicalIntentPorts | CanonicalCommunity>;
  /** The service's own verified owner grant window for each community (its
   * registration), never learned from a community reply. A community without
   * one cannot authorize a recognition request. */
  grants:ReadonlyMap<string,ActiveGrantWindow>;
  quotas:{service:number;community:number};
  queue:{send(message:RecognitionWake,options?:QueueSendOptions):Promise<unknown>};
  cancellation(ports:CanonicalIntentPorts,intent:AcceptedIntent):Promise<string>;
  withdrawal(ports:CanonicalIntentPorts,publication:VerifiedPublication):Promise<string>;
  providerTransport?:ProviderTransport;
  /** Identification deadline clock; tests substitute a fake one. */
  providerTimer?:ProviderDeadlineTimer;
  /** Allowlisted failure events; defaults to one JSON line on console.error. */
  diagnostics?:RecognitionFailureSink;
  /** Redacted held-gate alerts, already saved; defaults to one JSON line on console.error. */
  gateAlerts?:RecognitionGateAlertSink;
  /** Allowlisted enrollment timing events; defaults to one JSON line on console.info. */
  timingDiagnostics?:RecognitionTimingSink;
  /** Allowlisted reservation HTTP timing events; defaults to one JSON line on console.info. */
  reservationTimingDiagnostics?:RecognitionReservationTimingSink;
  /** Optional reservation HTTP soft deadline budget override (defaults to 24000ms). */
  reservationRequestBudgetMs?:number;
  /** Optional enrollment claim lease override (defaults to ENROLLMENT_CLAIM_LEASE_MS). */
  enrollmentLeaseMs?:number;
  journal:{epoch:string;restoreAnchorSha256:string};
  now?:()=>number;
}
export function sharedRecognitionRuntime(inputs:SharedRecognitionRuntimeInputs) {
  const credentials=Object.freeze({...inputs.credentials});
  const journal=Object.freeze({epoch:bytes32(inputs.journal.epoch),restoreAnchorSha256:bytes32(inputs.journal.restoreAnchorSha256)});
  const profile=recognitionProfile(inputs.profile),binding=validateProviderBinding(inputs.binding,profile,credentials),
    now=inputs.now??Date.now,store=()=>new RecognitionStore(inputs.db,profile.namespace,now),
    community=(id:string)=>{const ports=inputs.communities.get(id);insist(ports,'recognition_community_unconfigured',503);return canonicalCommunity(ports);};
  const ownerWindows=new Map<string,RecognitionWindow>();
  const localCommunity=(id:string)=>{const ports=inputs.communities.get(id);
    insist(ports && "db" in ports,'recognition_remote_withdrawal_or_cancellation_unconfigured',503);return ports;};
  const installation=async()=>{
    const row=await inputs.db.withSession('first-primary').prepare('SELECT * FROM shared_recognition_installation WHERE namespace=?').bind(profile.namespace)
      .first<{profile_sha256:string;journal_epoch:string;restore_anchor_sha256:string}>();
    insist(row?.profile_sha256===profile.sha256&&row.journal_epoch===journal.epoch&&row.restore_anchor_sha256===journal.restoreAnchorSha256,
      'recognition_restore_or_installation_unqualified',503);
  };
  const readAudioFrom=(ports:CanonicalCommunity,p:AcceptedIntent|VerifiedPublication,signal:AbortSignal)=>ports.audio(p,signal);
  const sampleFrom=(ports:CanonicalCommunity,onSample?:(durationMs:number)=>void)=>async(p:AcceptedIntent|VerifiedPublication,signal=new AbortController().signal)=>{
    const started=now();
    try {
      const bytes=await readAudioFrom(ports,p,signal),probe=await readMp3Probe(new Blob([bytes]).stream(),3600000,signal),
        window=await readMp3FrameWindow(new Blob([bytes]).stream(),probe.durationMs,'primary',4000000,signal);
      return {bytes:window.bytes,sampleSha256:sha256(window.bytes),audioSha256:p.audioSha256,canonicalAudioSha256:p.audioSha256};
    } finally {
      onSample?.(Math.max(0,now()-started));
    }
  };
  const source=(p:AcceptedIntent|VerifiedPublication)=>community(p.communityId).source(p);
  const readAudio=(p:AcceptedIntent|VerifiedPublication,signal:AbortSignal)=>readAudioFrom(community(p.communityId),p,signal);
  const sample=(p:AcceptedIntent|VerifiedPublication,signal=new AbortController().signal)=>sampleFrom(community(p.communityId))(p,signal);
  const quota=recognitionEffectBudget(inputs.db,profile.namespace,inputs.quotas,async(r:Recording)=>{
    const row=await inputs.db.withSession('first-primary').prepare(`SELECT community_id FROM shared_recognition_reservations WHERE recording_id=?
      UNION ALL SELECT community_id FROM shared_recognition_publications WHERE recording_id=? LIMIT 1`)
      .bind(r.recording_id,r.recording_id).first<{community_id:string}>();
    insist(row,'recognition_quota_owner_missing',503);return row.community_id;
  });
  const loadAuthority=async(id:string)=>{
    await installation();
    if(!inputs.communities.has(id))return null;
    const config=await community(id).currentConfiguration();
    insist(config.communityId===id&&canonical(config.policies.recognition)===canonical(profile),'recognition_profile_changed',403);
    return {namespace:profile.namespace,profileSha256:profile.sha256,communityId:id,communityOrigin:config.app.origin,
      publisher:config.publisher,configurationRevision:config.configurationRevision,enabled:true};
  };
  const catalog=acrCatalog({namespace:profile.namespace,origin:binding.catalogOrigin,bucketId:binding.bucketId,token:inputs.catalogToken,
    transport:inputs.providerTransport,timer:inputs.providerTimer,received:(kind,r,receipt)=>store().receipt(r,kind,receipt)});
  const verify=catalogVerification({credentials,transport:inputs.providerTransport,timer:inputs.providerTimer,
    sample,received:(r,receipt)=>store().receipt(r,'verify',receipt)});
  // The verified owner record of this source's intent, read in this wake,
  // narrowed by the service's own grant. Never learned from a community reply.
  const ownerAndGrantFrom=async(ports:CanonicalCommunity,p:AcceptedIntent|VerifiedPublication):Promise<RecognitionWindow>=>{
    // One live question for an accepted intent. `read` is never answered from
    // the attempt's memory; only a published source has to be looked up first.
    const accepted="schema" in p?p:await ports.source(p),snapshot=await ports.read(accepted.jobId);
    // The trusted canonical read verifies the current controller signature,
    // scope, account and original intent through the pinned local/HTTP reader.
    insist(canonical(snapshot.intent)===canonical(accepted),"recognition_source_changed",409);
    const {authorization}=ownerAuthorizationRecord(snapshot.ownerAuthorization);
    insist(hashJson(authorization)===accepted.ownerAuthorizationSha256,"recognition_owner_authority_changed",403);
    const grant=inputs.grants.get(p.communityId);insist(grant,"recognition_grant_window_unavailable",503);
    return {validFrom:Math.max(snapshot.ownerWindow.validFrom,grant.validFrom),expiresAt:Math.min(snapshot.ownerWindow.expiresAt,grant.expiresAt)};
  };
  const ownerAndGrant=(p:AcceptedIntent|VerifiedPublication)=>ownerAndGrantFrom(community(p.communityId),p);
  const inside=(window:RecognitionWindow)=>()=>{
    const at=Math.floor(now()/1000);
    insist(at>=window.validFrom&&at<window.expiresAt,"owner_authorization_outside_window",403);
  };
  const authorizeEffectWith=(getPorts:(id:string)=>CanonicalCommunity)=>async(effect:"lookup"|"upload"|"verify"|"delete",r:Recording,operationId?:string,p?:AcceptedIntent|VerifiedPublication)=>{
    await installation();validateProviderBinding(binding,profile,credentials);await quota(effect,r,operationId,p?.communityId);
    if(effect==='verify') {insist(p&&operationId,'recognition_source_changed',409);
      // Host authorization is reserved under the spending identity, so a
      // retried verification replays it; the window is checked at the send.
      const ports=getPorts(p.communityId),host=await ports.authorize(p,operationId),own=await ownerAndGrantFrom(ports,p);
      return inside({validFrom:Math.max(host.validFrom,own.validFrom),expiresAt:Math.min(host.expiresAt,own.expiresAt)});}
  };
  const beginEnrollmentAttempt=async(
    publication:AcceptedIntent|VerifiedPublication,
    observer:CanonicalAttemptObserver & { onSample?(durationMs:number):void },
  )=>{
    const openingEntry=inputs.communities.get(publication.communityId);
    insist(openingEntry,'recognition_community_unconfigured',403);
    const base=community(publication.communityId);
    const attempt=base.beginAttempt?await base.beginAttempt(observer):null;
    const portsFor=(id:string)=>{
      const currentEntry=inputs.communities.get(id);
      insist(currentEntry,'recognition_community_unconfigured',403);
      return attempt&&id===publication.communityId&&currentEntry===openingEntry?attempt.community:community(id);
    };
    const attemptVerify=catalogVerification({credentials,transport:inputs.providerTransport,timer:inputs.providerTimer,
      sample:(p,signal)=>sampleFrom(portsFor(p.communityId),observer.onSample)(p,signal),
      received:(r,receipt)=>store().receipt(r,'verify',receipt)});
    return {
      readAudio:(p:AcceptedIntent|VerifiedPublication,signal:AbortSignal)=>readAudioFrom(portsFor(p.communityId),p,signal),
      verify:attemptVerify,
      authorizeSource:async(p:AcceptedIntent|VerifiedPublication)=>{await portsFor(p.communityId).source(p);},
      authorizeUpload:async(p:AcceptedIntent|VerifiedPublication)=>inside(await ownerAndGrantFrom(portsFor(p.communityId),p)),
      authorizeEffect:authorizeEffectWith(portsFor),
      verifyFreshAuthority:async()=>{
        const currentEntry=inputs.communities.get(publication.communityId);
        insist(currentEntry,'recognition_community_unconfigured',403);
        insist(currentEntry===openingEntry,'recognition_pairing_changed',403);
        if(attempt) {
          const fresh=await attempt.verifyFreshAuthority();
          insist(fresh.communityId===publication.communityId&&canonical(fresh.policies.recognition)===canonical(profile),'recognition_profile_changed',403);
        } else {
          await loadAuthority(publication.communityId);
        }
      },
    };
  };
  const beginReservationAttempt=async(communityId:string,observer?:CanonicalAttemptObserver):Promise<ReservationAttempt|null>=>{
    await installation();
    const openingEntry=inputs.communities.get(communityId);
    if(!openingEntry) return null;
    const base=community(communityId);
    const attempt=base.beginAttempt?await base.beginAttempt(observer):null;
    const ports=attempt?attempt.community:base;
    const config=attempt?attempt.config:await base.currentConfiguration();
    insist(config.communityId===communityId&&canonical(config.policies.recognition)===canonical(profile),'recognition_profile_changed',403);
    const authority=recognitionAuthority({
      namespace:profile.namespace,profileSha256:profile.sha256,communityId,communityOrigin:config.app.origin,
      publisher:config.publisher,configurationRevision:config.configurationRevision,enabled:true,
    });
    const attemptOwnerWindows=new Map<string,RecognitionWindow>();
    const verifyIntent=async(jobId:string)=>{
      const s=await ports.read(jobId);
      // Keyed by the owner record's content hash, so the dates cannot differ between reads.
      attemptOwnerWindows.set(s.intent.ownerAuthorizationSha256,s.ownerWindow);
      ownerWindows.set(s.intent.ownerAuthorizationSha256,s.ownerWindow);
      return s.intent;
    };
    const attemptOriginal=originalIdentification({
      credentials,transport:inputs.providerTransport,timer:inputs.providerTimer,now,sample:sampleFrom(ports),
      authorize:async(p,id)=>{const host=await ports.authorize(p,id),
        grant=inputs.grants.get(p.communityId),owner=attemptOwnerWindows.get(p.ownerAuthorizationSha256)??ownerWindows.get(p.ownerAuthorizationSha256);
        insist(grant,"recognition_grant_window_unavailable",503);insist(owner,"recognition_owner_window_unavailable",503);
        return {validFrom:Math.max(host.validFrom,grant.validFrom,owner.validFrom),expiresAt:Math.min(host.expiresAt,grant.expiresAt,owner.expiresAt)};},
      recover:async operationId=>{const row=await inputs.db.withSession("first-primary").prepare("SELECT receipt_json FROM shared_recognition_original_calls WHERE operation_id=? AND state='received'").bind(operationId).first<{receipt_json:string|null}>();return row?.receipt_json?JSON.parse(row.receipt_json):null;},
    });
    // Preserves loadAuthority in the stack trace for authority-recheck hooks.
    const loadAuthorityRecheck=async()=>{
      await installation();
      const currentEntry=inputs.communities.get(communityId);
      insist(currentEntry&&currentEntry===openingEntry,'recognition_pairing_changed',403);
      const freshConfig=attempt?await attempt.verifyFreshAuthority():await base.currentConfiguration();
      insist(freshConfig.communityId===communityId&&canonical(freshConfig.policies.recognition)===canonical(profile),'recognition_profile_changed',403);
      const freshAuthority=recognitionAuthority({
        namespace:profile.namespace,profileSha256:profile.sha256,communityId,communityOrigin:freshConfig.app.origin,
        publisher:freshConfig.publisher,configurationRevision:freshConfig.configurationRevision,enabled:true,
      });
      insist(canonical(freshAuthority)===canonical(authority),'recognition_pairing_changed',403);
    };
    return {
      authority,
      verifyIntent,
      verifyPosting:(p,posting)=>ports.posting(p,posting),
      verifyPublication:(p,posting)=>ports.publication(p,posting),
      retiredOwnerWindow:(p)=>{
        const owner=attemptOwnerWindows.get(p.ownerAuthorizationSha256);
        const active=inputs.grants.get(communityId);
        const at=Math.floor(now()/1000);
        return p.communityId===communityId && !!owner && !!active &&
          isWindowRetiredByActive(owner, active, at);
      },
      original:attemptOriginal,
      verifyFreshAuthority:loadAuthorityRecheck,
    };
  };
  const wakeRecording=async(recordingId:string)=>{await inputs.queue.send({kind:'recording',recordingId});};
  const service=sharedRecognitionService({db:inputs.db,namespace:profile.namespace,profileSha256:profile.sha256,origin:profile.origin,
    statusSigner:inputs.signer,now,loadAuthority,
    async verifyPublication(a,postId,revision) {
      return community(a.communityId).findPublication(postId,revision);
    },
    verifyWithdrawal:(a,p)=>inputs.withdrawal(localCommunity(a.communityId),p),
    async resolveEnrollment(){throw new Error('recognition_reservation_required');},
    wake:wakeRecording,
    enrollment:{catalog,readAudio,verify,beginAttempt:beginEnrollmentAttempt,
      timing:inputs.timingDiagnostics,leaseMs:inputs.enrollmentLeaseMs,
      authorizeSource:async p=>{await source(p);},
      authorizeUpload:async p=>inside(await ownerAndGrant(p)),
      recoverVerification:async r=>{const receipt=await store().verificationReceipt(r);return receipt?verificationFromReceipt(r,receipt):null;},
      authorizeEffect:authorizeEffectWith(community)},
    reservations:{db:inputs.db,profile,signer:inputs.signer,now,loadAuthority,beginAttempt:beginReservationAttempt,diagnostics:inputs.diagnostics,
      timingDiagnostics:inputs.reservationTimingDiagnostics,gateAlerts:inputs.gateAlerts,requestBudgetMs:inputs.reservationRequestBudgetMs,
      verifyIntent:async(a,jobId)=>{const s=await community(a.communityId).read(jobId);
        // Keyed by the owner record's content hash, so the dates cannot differ between reads.
        ownerWindows.set(s.intent.ownerAuthorizationSha256,s.ownerWindow);return s.intent;},
      verifyPosting:(a,p,posting)=>community(a.communityId).posting(p,posting),
      verifyPublication:(a,p,posting)=>community(a.communityId).publication(p,posting),
      verifyCancellation:(a,p)=>inputs.cancellation(localCommunity(a.communityId),p),
      original:originalIdentification({credentials,transport:inputs.providerTransport,timer:inputs.providerTimer,now,sample,
        // The send window is the community's reply narrowed by the service's own
        // grant and the verified owner record of this intent, read at freshness.
        authorize:async(p,id)=>{const host=await community(p.communityId).authorize(p,id),
          grant=inputs.grants.get(p.communityId),owner=ownerWindows.get(p.ownerAuthorizationSha256);
          insist(grant,"recognition_grant_window_unavailable",503);insist(owner,"recognition_owner_window_unavailable",503);
          return {validFrom:Math.max(host.validFrom,grant.validFrom,owner.validFrom),expiresAt:Math.min(host.expiresAt,grant.expiresAt,owner.expiresAt)};},
        // The receipt callback is the canonical journal. A missing retained response is unresolved.
        recover:async operationId=>{const row=await inputs.db.withSession("first-primary").prepare("SELECT receipt_json FROM shared_recognition_original_calls WHERE operation_id=? AND state='received'").bind(operationId).first<{receipt_json:string|null}>();return row?.receipt_json?JSON.parse(row.receipt_json):null;}}),quotas:inputs.quotas,
      wake:async reservationId=>{await inputs.queue.send({kind:'reservation',reservationId});},wakeRecording},
  });
  /** What one recording run leads to at once, rather than at the next minute
   * cron: its reservations when it is ready, or another look at the Console. */
  const followUp=async(recordingId:string,result:EnrollmentResult)=>{
    if(result==='ready') {
      for(const reservationId of await store().waitingReservations(recordingId)) await inputs.queue.send({kind:'reservation',reservationId});
    } else if(result==='progress'||result==='waiting') {
      const attempt=await store().quickCheckAttempt(recordingId),delaySeconds=attempt===null?null:quickCheckDelay(attempt);
      if(attempt!==null&&delaySeconds!==null) await inputs.queue.send({kind:'recording',recordingId,attempt},{delaySeconds});
    }
  };
  /** Tells the community once that recognition of its song has ended. It carries
   * no result. It never fails and is not logged beyond a silence: without it, or
   * with a community that does not know it, the community looks by itself. It
   * never waits either: one run at a time serves the songs of all communities. */
  const wakeSite=async(reservationId:string)=>{
    try {
      const row=await inputs.db.withSession('first-primary').prepare('SELECT community_id,job_id FROM shared_recognition_reservations WHERE reservation_id=? AND namespace=?')
        .bind(reservationId,profile.namespace).first<{community_id:string;job_id:string}>();
      if(row) await community(row.community_id).wake?.(row.job_id);
    } catch { /* A hint only. */ }
  };
  return {
    async fetch(request:Request) {
      const started=now();
      try {await atStage('installation',installation);}
      catch(error) {
        reportRecognitionFailure(inputs.diagnostics,()=>recognitionFailureEvent({event:'recognition_request_failure'},error,now()-started));
        throw error;
      }
      return service.fetch(request);
    },
    async queue(batch:Pick<MessageBatch<RecognitionWake>,'messages'>) {
      for(const message of batch.messages) {
        const started=now();
        try {
          await atStage('installation',installation);
          let ended:string|undefined;
          if(message.body.kind==='reservation') {
            const {reservationId}=message.body,state=await service.runReservation(reservationId);
            if(state==='ready'||state==='held') ended=reservationId;
          } else {
            const {recordingId,attempt}=message.body,result=await service.run(recordingId,undefined,attempt);
            // The run itself is done and durable. A follow-up that cannot be
            // queued is left to the cron rather than repeating the run.
            try {await followUp(recordingId,result);}
            catch(error) {
              reportRecognitionFailure(inputs.diagnostics,()=>recognitionFailureEvent(
                {event:'recognition_queue_failure',kind:'recording',recordingId,stage:'recording_run'},error,now()-started));
            }
          }
          message.ack();
          // Only now, so that it can never repeat this run.
          if(ended!==undefined) await wakeSite(ended);
        } catch(error) {
          const body=message.body;
          reportRecognitionFailure(inputs.diagnostics,()=>recognitionFailureEvent(body.kind==='reservation'
            ?{event:'recognition_queue_failure',kind:'reservation',reservationId:body.reservationId}
            :{event:'recognition_queue_failure',kind:'recording',recordingId:body.recordingId,stage:'recording_run'},error,now()-started));
          message.retry({delaySeconds:isHostTimeout(error)?hostTimeoutRetryDelay(message.attempts):60});
        }
      }
    },
    async scheduled() {
      await installation();
      // Looking first keeps a queue outage from hiding a held gate, and a
      // failed look never keeps the waiting songs from being woken.
      const started=now();
      // Two looks, so that a failure of one does not silence the other.
      for(const look of [watchGate,watchWaiting]) {
        try {await look(inputs.db,profile.namespace,started,inputs.gateAlerts);}
        catch(error) {
          reportRecognitionFailure(inputs.diagnostics,()=>recognitionFailureEvent({event:'recognition_queue_failure',stage:'gate_watch'},error,now()-started));
        }
      }
      return service.recover();
    },
  };
}
