import { canonical, hashJson, insist, object } from "./common.ts";
import { catalogObligation, retainCatalogChainReceipt, retainCatalogPosting } from "./catalog-outbox.ts";
import { canonicalPosting, readCanonicalIntent, sharedIntentAuthority, type CanonicalIntentPorts } from "../recognition/canonical-intent.ts";
import { reservationClient } from "../recognition/reservation-client.ts";
import { identified, originalRefusals, signedRefusal } from "../recognition/reservation-receipt.ts";
import { preparedOperation, type OperationResult, type Reconciliation } from "./publication.ts";
import { parseTransaction } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { ExternalOperation } from "./publication-store.ts";
import { reservationId, type PostingBinding } from "../recognition/intent.ts";
export interface CatalogPublicationPorts extends CanonicalIntentPorts {
  publisher:PrivateKeyAccount;
  /** Bind the installed RPC transport to one collector request, including retries. */
  collectorClient?(client:import("viem").PublicClient,check:()=>void):import("viem").PublicClient;
  transport?:(request:Request)=>Promise<Response>;
  now?:()=>number;
  /** Applied at the actual mutating transport boundary; status remains read-only. */
  beforeCatalogDispatch?(operation:ExternalOperation,finalFence:()=>Promise<void>):Promise<void>;
  /** Set only when beforeCatalogDispatch always ends its own proof with a live
   * Directory read. Without it, a request is sent on a separate new proof. */
  dispatchProvesAuthority?:true;
}
/** `attempt` is the caller's view of `ports` for one leased step. Supplying the
 * same view again lets that step reuse what it has already proved. */
export async function catalogPublication(ports:CatalogPublicationPorts,operation:ExternalOperation,lease:string|null|undefined,
  attempt:CatalogPublicationPorts=sharedIntentAuthority(ports)) {
  const {intent:p,config,input}=await readCanonicalIntent(attempt,operation.job_id);
  insist(config.policies.recognition,"recognition_profile_required",503);
  insist(lease && input.job.lease_token===lease,"publication_lease_lost",409);
  const fence=async()=>{
    const live=await ports.db.withSession('first-primary').prepare(`SELECT e.request_hash,e.prepared_json FROM external_operations e
      JOIN publication_jobs j ON j.job_id=e.job_id WHERE e.operation_id=? AND e.job_id=? AND j.phase=? AND j.lease_token=? AND j.lease_until>?
      AND (e.status IN ('prepared','running','uncertain','confirmed') OR
        (e.status='failed' AND e.step='catalog_reserve' AND e.result_json=? AND e.error_code IN (${originalRefusals.map(()=>'?').join(',')})))`)
      .bind(operation.operation_id,p.jobId,operation.step,lease,Date.now(),operation.status==='failed'?operation.result_json:null,...originalRefusals).first<{request_hash:string;prepared_json:string|null}>();
    insist(live?.request_hash===operation.request_hash&&live.prepared_json===operation.prepared_json,"publication_lease_lost",409);
  };
  const client=reservationClient({profile:config.policies.recognition,publisher:ports.publisher,now:ports.now,transport:async(request)=>{
      if(new URL(request.url).pathname!=="/v1/reservations/status") {
        insist(operation.status!=="failed","invalid_failed_receipt",409);
        await ports.beforeCatalogDispatch?.(operation,fence);
      }
      return (ports.transport ?? fetch)(request);
    },
    current:async(_,purpose)=>{
      const dispatchProves=!!ports.beforeCatalogDispatch&&ports.dispatchProvesAuthority===true;
      const live=await readCanonicalIntent(purpose==="effect"||(purpose==="send"&&!dispatchProves)?ports:attempt,p.jobId);
      insist(canonical(live.intent)===canonical(p),"recognition_intent_changed",409);
      insist(canonical(live.config)===canonical(config),"recognition_authority_changed",403);
    },
    beforeSend:fence});
  const result=(recordingId:string,state:string,publicationSha256:string|null=null):OperationResult=>({kind:'confirmed',providerId:hashJson({intent:hashJson(p),state}),
    value:{reservationId:reservationId(p),
      intentSha256:hashJson(p),recordingId,state,publicationSha256,
      decision:{decision:'publish',rating:'rating' in input.metadata&&input.metadata.rating==='adult'?'adult_18':'general'},evidenceSha256:hashJson(p)}});
  // Stable operation values exclude per-request nonce, issue time and signature.
  const stable=(r:{reservationId:string;recordingId:string|null;state:string;publicationSha256:string|null})=>{
    insist(r.recordingId,"catalog_pending",503);
    const v=result(r.recordingId,r.state==='committed'?'committed':'ready',r.publicationSha256);
    v.value.reservationId=r.reservationId;return v;
  };
  return {
    /** `early`: the caller can use the time until the catalog is ready. */
    async reserve(mode:'execute'|'reconcile',early=false):Promise<Reconciliation & {identified?:true}> {
      let r;
      if(mode==='execute')r=await client.reserve(p);
      else {
        const evidence=await client.statusEvidence(p,early);
        if(evidence.payload.purpose==='reservation_absent')return {kind:'absent',proof:canonical({request:evidence.request,receipt:evidence.receipt})};
        r=evidence.payload;
        const refusal=signedRefusal(r.state);
        if(r.purpose==="accepted_intent" && refusal && (r.state==="cancelled" || (r.recordingId===null && r.recordingState===null)) &&
          r.postingSha256===null && r.publicationSha256===null) {
          const value={reservationId:r.reservationId,intentSha256:r.intentSha256,state:refusal};
          return {kind:"rejected",code:refusal,providerId:hashJson(value),value};
        }
      }
      if(!['ready','committing','committed'].includes(r.state)||r.recordingState!=='ready') return {kind:'unknown',...(identified(r)?{identified:true as const}:{})};
      // Revalidating a saved rejection is read-only, even if a conflicting
      // signed status would ordinarily advance this reservation.
      insist(operation.status!=="failed","catalog_receipt_changed",503);
      await ports.db.prepare("UPDATE publication_catalog_obligations SET state='reserved' WHERE job_id=? AND intent_sha256=? AND state='pending'")
        .bind(p.jobId,hashJson(p)).run();
      // An original admission stays the same even after later commitment.
      return stable({...r,state:'ready',publicationSha256:null});
    },
    async bind() {
      const prepared=preparedOperation(operation);
      insist(prepared.replay.kind==='same_signed_transaction',"recognition_signed_posting_required",409);
      const tx=parseTransaction(prepared.replay.signedTransaction);
      insist(tx.nonce!==undefined,"recognition_signed_posting_required",409);
      const posting:PostingBinding={operationId:operation.operation_id,requestHash:operation.request_hash,
        signedTransaction:prepared.replay.signedTransaction,transactionHash:prepared.replay.transactionHash,nonce:tx.nonce};
      await retainCatalogPosting(ports.db,p,posting);await canonicalPosting(attempt,p,posting);
      await client.bind(p,posting);await fence();
    },
    async commit(mode:'execute'|'reconcile'):Promise<Reconciliation> {
      await retainCatalogChainReceipt(ports.db,p);
      const obligation=await catalogObligation(ports.db,p.jobId),posting=await canonicalPosting(attempt,p,JSON.parse(obligation.posting_json!));
      const r=mode==='execute'?await client.commit(p,posting):await client.statusEvidence(p);
      const proof=()=>canonical({request:r.request,receipt:r.receipt});
      if(r.payload.state!=='committed') return r.payload.state==='committing'&&mode==='reconcile' ? {kind:'absent',proof:proof()} : {kind:'unknown'};
      insist(r.payload.recordingState==='ready'&&r.payload.postingSha256===hashJson(posting)&&r.payload.publicationSha256,"catalog_promotion_pending",503);
      await ports.db.prepare(`UPDATE publication_catalog_obligations SET state='complete',promotion_receipt_json=?
        WHERE job_id=? AND intent_sha256=? AND chain_receipt_json IS NOT NULL AND posting_json=? AND state='receipt' AND promotion_receipt_json IS NULL`)
        .bind(canonical(r.receipt),p.jobId,hashJson(p),canonical(posting)).run();
      // An authenticated committed status proves the same immutable posting.
      // Retain that actual receipt locally even after the owner's window closes;
      // never send another commit merely to manufacture a missing local receipt.
      if((await catalogObligation(ports.db,p.jobId)).state!=='complete') return {kind:'absent',proof:proof()};
      return stable(r.payload);
    },
  };
}
