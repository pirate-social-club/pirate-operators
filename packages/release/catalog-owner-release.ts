import type {ManagedAdmissionGate} from "./managed-admission-gate.ts";
import { sha256 } from "viem";
import { canonical, hashJson, insist } from "../community/common.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import type { CanonicalIntentPorts } from "../recognition/canonical-intent.ts";
import { canonicalCommunity, type CanonicalCommunity } from "../recognition/canonical-community.ts";
import { reservationId } from "../recognition/intent.ts";
import type { ReservationClient } from "../recognition/reservation-client.ts";
import type { AdmittedRelease, ReleaseContext } from "./authority.ts";
import { ownerBudgetKey, reserveOwnerBudget, type OwnerBudgetGrant } from "./owner-grant.ts";

/** Reviewed private composition only. No JSON factory or health substitute. */
export interface CatalogOwnerReleaseInputs {
  canonical(communityId:string):Promise<CanonicalIntentPorts | CanonicalCommunity>;
  recognition(communityId:string):Promise<Pick<ReservationClient,"ready">>;
}
export interface CatalogOwnerReleaseOptions {
  /** Only `role === "audio"` needs private audio bytes fetched; defaults to true
   * for standalone callers. */
  includeAudio?: boolean;
  /** Skip the initial recognition `ready()` call only when an `owner_releases`
   * row already exists, `recordingId` is not needed to build the artifact, and
   * the caller enforces a live `ready()` check before any pin add or reply. */
  deferReadyWhenPriorExists?: boolean;
  /** Skip the trailing `ports.read()` re-anchor when the caller guarantees a
   * fresh post-ready canonical re-anchor before any pin add or reply. */
  skipPostReadyReanchor?: boolean;
}
export async function establishCatalogOwnerRelease(db:D1Database,context:ReleaseContext,grant:OwnerBudgetGrant,config:CommunityConfig,
  inputs:CatalogOwnerReleaseInputs,now:number|undefined,mode:'execute'|'reconcile',admissionGate?:ManagedAdmissionGate,
  options?:CatalogOwnerReleaseOptions):Promise<AdmittedRelease|null> {
  const ports=canonicalCommunity(await inputs.canonical(config.communityId)),snapshot=await ports.read(context.jobId),{intent:p,config:fresh}=snapshot;
  insist(canonical(fresh)===canonical(config)&&context.recipient===grant.ownerWallet&&
    context.postId===p.postId&&context.authorId===snapshot.context.authorId&&context.admissionId===snapshot.context.admissionId&&
    canonical(context)===canonical(snapshot.context),"catalog_release_context_changed",409);
  const scope=ownerBudgetKey(grant,'songs').scope,key=hashJson({owner:scope,jobId:p.jobId}),
    requestHash=hashJson({context,scope,period:ownerBudgetKey(grant,'songs').period,configuration:hashJson(config)}),evidence=hashJson(p);
  const prior=await db.withSession('first-primary').prepare('SELECT * FROM owner_releases WHERE job_id=?').bind(p.jobId)
    .first<{release_key:string;request_hash:string;context_json:string;admission_sha256:string;created_at:number}>();
  if(mode==='reconcile'&&!prior)return null;
  const includeAudio=options?.includeAudio ?? true;
  let audioBytes:Uint8Array|undefined;
  if(includeAudio) {
    audioBytes=await ports.audio(p);
    insist(audioBytes.byteLength===p.audioBytes&&sha256(audioBytes)===p.audioSha256,'catalog_private_media_changed',409);
  }
  const deferReady=Boolean(options?.deferReadyWhenPriorExists && mode==='execute' && prior);
  let recordingId='';
  let readyExpiresAt:number|undefined;
  if(!deferReady) {
    const client=await inputs.recognition(config.communityId),ready=await client.ready(p);
    insist(ready.intentSha256===hashJson(p)&&ready.reservationId===reservationId(p)&&ready.recordingId,"catalog_pending",503);
    recordingId=ready.recordingId;
    readyExpiresAt=ready.expiresAt;
  }
  if(mode==='execute') {
    await reserveOwnerBudget(db,grant,'songs',`owner-song:${p.jobId}`,requestHash,'1',now,admissionGate ? ()=>admissionGate.reservationCondition(grant,{operationId:`owner-song:${p.jobId}`,requestHash,asset:'songs',requested:'1'}) : undefined);
    await db.prepare(`INSERT INTO owner_releases(job_id,release_key,owner_scope,request_hash,context_json,admission_sha256,created_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).bind(p.jobId,key,scope,requestHash,canonical(context),evidence,Math.floor(p.acceptedAt/1000)).run();
  }
  const saved=await db.withSession('first-primary').prepare('SELECT * FROM owner_releases WHERE job_id=?').bind(p.jobId)
    .first<{release_key:string;request_hash:string;context_json:string;admission_sha256:string;created_at:number}>();
  insist(saved?.release_key===key&&saved.request_hash===requestHash&&saved.context_json===canonical(context)&&saved.admission_sha256===evidence,
    'owner_release_already_bound',409);
  if(!options?.skipPostReadyReanchor) {
    // Both private inputs and readiness were awaited; re-anchor canonical authority.
    insist(canonical((await ports.read(p.jobId)).intent)===canonical(p),'catalog_release_changed',409);
  }
  return {context,grant:{sha256:key,contentSha256:p.audioSha256},unregistered:true,config,
    prepared:{title:snapshot.title,lyrics:snapshot.lyrics},
    decision:{decision:'publish',rating:context.rating==='adult'?'adult_18':'general',coverDisplayed:false,
      used:[evidence],missing:[],reasons:['owner_declaration_automated_content_deferred']},
    evidenceSha256:evidence,createdAt:saved.created_at,audioObjectKey:p.audioObjectKey,
    catalog:{intent:p,recordingId,...(readyExpiresAt!==undefined ? {readyExpiresAt} : {}),...(audioBytes ? {audioBytes} : {})}};
}
