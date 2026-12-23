import type { PrivateKeyAccount } from "viem/accounts";
import { bytes32, canonical, hashJson, insist, object, token } from "../community/common.ts";
import { signRecognitionRequest, type RecognitionAction } from "./authorization.ts";
import { recognitionProfile, reservationId, type AcceptedIntent, type PostingBinding, type RecognitionProfile } from "./intent.ts";
import { ENOUGH_HEADER, ENOUGH_IDENTIFIED, identified, signedRefusal, verifyReservation, type ReservationReceipt } from "./reservation-receipt.ts";
export interface ReservationClientPorts {
  profile:RecognitionProfile; publisher:PrivateKeyAccount;
  /** `effect` proves current authority again rather than reusing a proof. It
   * marks the check before any reply is accepted. `send` marks the last check
   * before a request that may change the reservation, and also needs a new
   * proof unless the transport makes one itself directly before it sends. */
  current(intent:AcceptedIntent,purpose?:"observe"|"send"|"effect"):Promise<void>;
  /** Lease, exact operation and local journal checked at the actual transport boundary. */
  beforeSend(intent:AcceptedIntent):Promise<void>;
  transport?:(request:Request)=>Promise<Response>;
  now?:()=>number;
}
export function reservationClient(ports:ReservationClientPorts) {
  const profile=recognitionProfile(ports.profile),now=ports.now??Date.now;
  const request=async(p:AcceptedIntent,path:string,action:RecognitionAction,posting?:PostingBinding,nonce?:string,early=false,cancelledUnder?:number)=>{
    await ports.current(p);
    insist(p.profileSha256===profile.sha256&&p.namespace===profile.namespace,"recognition_profile_changed",409);
    const configurationRevision=cancelledUnder??p.configurationRevision,issuedAt=Math.floor(now()/1000), wire=await signRecognitionRequest(ports.publisher,{
      namespace:profile.namespace as `0x${string}`,profileSha256:profile.sha256 as `0x${string}`,action,
      communityId:p.communityId as `0x${string}`,communityOrigin:p.communityOrigin,serviceOrigin:profile.origin,
      configurationRevision,nonce:nonce?bytes32(nonce):hashJson({nonce:token()}),issuedAt,expiresAt:issuedAt+120,
    },{jobId:p.jobId,...(posting?{posting}:{}),...(action==='intent_cancel'?{intent:p}:{})});
    await ports.current(p,action==='intent_status'?"observe":"send");await ports.beforeSend(p);
    const response=await (ports.transport??fetch)(new Request(profile.origin+path,{method:'POST',redirect:'manual',
      signal:AbortSignal.timeout(30000),headers:{'content-type':'application/json',...(early?{[ENOUGH_HEADER]:ENOUGH_IDENTIFIED}:{})},body:canonical(wire)}));
    insist(response.ok,"recognition_catalog_pending",503);
    const receipt=object(await response.json()).receipt;
    const purpose=(action==='intent_status'||action==='intent_cancel')&&object(object(receipt).payload).purpose==='reservation_absent'?'reservation_absent':
      action==='intent_bind'?'posting_bound':action==='intent_commit'?'publication_promoted':'accepted_intent';
    const payload=await verifyReservation(receipt,profile,{communityId:p.communityId,configurationRevision,
      intentSha256:hashJson(p),reservationId:reservationId(p),requestSha256:hashJson(wire),
      purpose},Math.floor(now()/1000));
    // Authority may have changed while the service was answering.
    await ports.current(p,"effect");await ports.beforeSend(p);
    insist(payload.expiresAt>Math.floor(now()/1000),"recognition_reservation_expired",403);
    return {payload,receipt,request:wire};
  };
  const ready=(p:ReservationReceipt)=>{
    insist((p.state==='ready'||p.state==='committing'||p.state==='committed')&&p.recordingId&&p.recordingState==='ready',"catalog_pending",503);return p;
  };
  return {
    async reserve(p:AcceptedIntent) { return ready((await request(p,'/v1/reservations','intent_reserve')).payload); },
    async status(p:AcceptedIntent) {return (await request(p,'/v1/reservations/status','intent_status')).payload;},
    /** `early`: an answer that the song is identified is enough. */
    async statusEvidence(p:AcceptedIntent,early=false) {return request(p,'/v1/reservations/status','intent_status',undefined,undefined,early);},
    async ready(p:AcceptedIntent) {return ready((await request(p,'/v1/reservations/status','intent_status')).payload);},
    /** Preserve the original service signature and caller challenge across the
     * community proxy; a publisher response alone is not catalog readiness.
     * `early` is for storing the song's files, which needs no more than its
     * identification. */
    async readyEvidence(p:AcceptedIntent,nonce:string,early=false) {
      const result=await request(p,'/v1/reservations/status','intent_status',undefined,nonce,early);
      if(!(early&&identified(result.payload))) ready(result.payload);
      return result;
    },
    /** For a song its site has ended for good, under the site's present
     * configuration. Returns once the service has signed that the song is over
     * or was never there. Repeating it changes nothing. */
    async cancel(p:AcceptedIntent,configurationRevision:number) {
      const {payload}=await request(p,'/v1/reservations/cancel','intent_cancel',undefined,undefined,false,configurationRevision);
      insist(payload.postingSha256===null&&payload.publicationSha256===null&&
        (payload.state==='absent'||payload.state==='cancelled'||payload.state==='held'||signedRefusal(payload.state)!==null),"catalog_cancel_pending",503);
      return payload;
    },
    async bind(p:AcceptedIntent,posting:PostingBinding) {
      const result=await request(p,'/v1/reservations/bind','intent_bind',posting);
      insist(result.payload.state==='committing'&&result.payload.recordingState==='ready'&&result.payload.postingSha256===hashJson(posting),"catalog_posting_binding_changed",409);return result;
    },
    async commit(p:AcceptedIntent,posting:PostingBinding) {
      const result=await request(p,'/v1/reservations/commit','intent_commit',posting);
      insist(result.payload.state==='committed'&&result.payload.recordingState==='ready'&&result.payload.postingSha256===hashJson(posting)&&result.payload.publicationSha256,
        "catalog_promotion_pending",503);return result;
    },
  };
}
export type ReservationClient=ReturnType<typeof reservationClient>;
