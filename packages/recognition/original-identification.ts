import { sha256 } from "viem";
import { hashJson, hashText, insist, object } from "../community/common.ts";
import { identifyMp3, parseAcrResponse, type AcrCredentials } from "../moderation/acrcloud.ts";
import { atStage, atStageSync } from "../moderation/failure-stage.ts";
import { providerFetch, providerJson, type ProviderDeadlineTimer, type ProviderResponse, type ProviderTransport } from "../moderation/provider-http.ts";
import type { RecognitionWindow } from "./canonical-intent.ts";
import type { AcceptedIntent } from "./intent.ts";
import { providerAnswer } from "./provider-answers.ts";
import type { RecognitionStore } from "./store.ts";
/** Raw receipt is durably retained by identifyMp3's receipt callback before interpretation. */
export interface OriginalIdentification {
  /** beforeSend runs as the freshness and final freshness checks. The host's
   * authorization in between proves the intent itself, so only the final one
   * has to ask for it. journal records the call just before the provider
   * request, and release undoes it only when the request provably never
   * reached the transport. */
  identify(intent:AcceptedIntent,operationId:string,received:(receipt:ProviderResponse)=>Promise<void>,beforeSend:(check:'freshness'|'final')=>Promise<void>,
    journal:{dispatching:()=>Promise<void>;release:()=>Promise<void>}):Promise<void>;
  recover(operationId:string):Promise<ProviderResponse|null>;
}
export function originalIdentification(options:{credentials:AcrCredentials;transport?:ProviderTransport;timer?:ProviderDeadlineTimer;
  /** Milliseconds; the service clock. */
  now?:()=>number;
  sample(intent:AcceptedIntent):Promise<{bytes:Uint8Array;sampleSha256:string;audioSha256:string}>;
  authorize(intent:AcceptedIntent,operationId:string):Promise<RecognitionWindow>;
  recover(operationId:string):Promise<ProviderResponse|null>}):OriginalIdentification {
  return {recover:options.recover, async identify(p,id,received,beforeSend,journal) {
    const sample=await atStage("sample_read",async()=>{
      const read=await options.sample(p);
      insist(read.audioSha256===p.audioSha256 && sha256(read.bytes)===read.sampleSha256,"recognition_sample_changed",409);
      return read;
    });
    // The request is signed first. Freshness, host authorization and the final
    // freshness check then run in order at the send boundary, and the provider
    // deadline starts only after all three. The owner's spending window from
    // the authorization is checked after them, and again synchronously after
    // the journal returns, immediately before the deadline and the transport
    // call. A replayed authorization does not recheck time on the host, so
    // these checks are what keep a retry inside the window.
    const now=options.now??Date.now;
    let window:RecognitionWindow|undefined;
    const inside=()=>{
      const seconds=Math.floor(now()/1000);
      insist(window&&seconds>=window.validFrom&&seconds<window.expiresAt,"owner_authorization_outside_window",403);
    };
    await identifyMp3(sample.bytes,options.credentials,received,options.transport??providerFetch,undefined,{timer:options.timer,
      async before() {
        await atStage("freshness",()=>beforeSend('freshness'));
        window=await atStage("authorization",()=>options.authorize(p,id));
        await atStage("final_freshness",()=>beforeSend('final'));
        atStageSync("authorization_window",inside);
      },
      commit:()=>atStage("journal_dispatch",journal.dispatching),
      handoff:()=>atStageSync("handoff_window",inside),
      release:()=>atStage("journal_release",journal.release)});
  }};
}
/** What one saved identification answer establishes.
 * conclusive: the provider reported a match or no match.
 * transient: every other status or code, a success that is not JSON, or none.
 *   The service is at fault. It says nothing about the song, and an identification changes nothing at the provider, so the same
 *   lookup may be repeated.
 * inconclusive: code 2004, the audio has no fingerprint.
 * invalid: altered. It supports no decision. */
export type IdentificationAnswer = "conclusive" | "transient" | "inconclusive" | "invalid";
export function identificationAnswer(receipt:ProviderResponse):IdentificationAnswer {
  if(!Number.isInteger(receipt.status) || typeof receipt.contentType!=="string" || typeof receipt.body!=="string" ||
    hashText(receipt.body)!==receipt.bodySha256) return "invalid";
  if(providerAnswer("lookup",receipt).cause==="service") return "transient";
  return object(object(providerJson(receipt)).status).code===2004 ? "inconclusive" : "conclusive";
}
/** Saved in place of an answer that never came. A lookup changes nothing at the
 * provider, so it is asked again like one whose answer was no use. */
export const NO_ANSWER:ProviderResponse={status:0,contentType:"",requestId:null,body:"",bodySha256:hashText("")};
/** An answer superseded by a repeat of the same lookup, kept beside the newer one. */
export interface SupersededAnswer {
  startedAt:number; status:number; contentType:string; requestId:string|null; bodySha256:string;
  /** Null when too large to keep; the hash remains. */
  body:string|null;
  /** Set when this answer matched commercial music, also if its body is gone. */
  music?:true;
}
const KEPT_BODY=16*1024, KEPT_BODIES=5;
/** Waits before each repeat: quickly at first, every 10 minutes through the
 * first two hours, then hourly, for a day in all. Their number is the bound
 * on repeats. */
export const LOOKUP_REPEAT_DELAYS_MS:readonly number[]=[1,2,4,8,...Array<number>(11).fill(10),...Array<number>(22).fill(60)].map(m=>m*60_000);
export function supersededAnswers(saved:unknown):SupersededAnswer[] {
  const attempts=object(saved).attempts;
  if(attempts===undefined) return [];
  insist(Array.isArray(attempts),"recognition_original_receipt_conflict",409);
  return attempts as SupersededAnswer[];
}
/** When this song was first looked up. A repeat overwrites started_at. */
export function firstLookupAt(call:{receipt_json:string|null;started_at:number}) {
  return (call.receipt_json===null?undefined:supersededAnswers(JSON.parse(call.receipt_json))[0]?.startedAt)??call.started_at;
}
/** A usable success that says the audio has no fingerprint. The same audio gives
 * the same answer. Other definite answers may be about our own access. */
export function withoutFingerprint(receipt:ProviderResponse) {
  return receipt.status>=200 && receipt.status<300 && identificationAnswer(receipt)==="inconclusive" &&
    object(object(providerJson(receipt)).status).code===2004;
}
export type LookupRepeat = { kind:"none" | "exhausted" } | { kind:"waiting"; at:number } | { kind:"due"; at:number; attempts:SupersededAnswer[] };
/** A match or no-match describes the catalog it was asked about. Once the catalog
 * has moved, no write accepts it, so only a fresh answer can move the song on. */
export const outdatedAnswer=(receipt:ProviderResponse,call:{catalog_revision:number},revision:number)=>
  identificationAnswer(receipt)==="conclusive" && call.catalog_revision<revision;
/** A usable match with commercial music. It does not depend on our catalog. */
function commercialMatch(receipt:ProviderResponse) {
  if(identificationAnswer(receipt)!=="conclusive") return false;
  try {return originalMatches(receipt)?.music===true;} catch {return false;}
}
/** Whether an earlier answer for this song matched commercial music. No later
 * answer takes that back. A private match keeps the rule that only the answer
 * about the current catalog counts. Rows from before the mark show it by their
 * body, if that was kept. */
export const earlierCommercialMatch=(saved:unknown)=>supersededAnswers(saved).some(a=>
  a.music===true || (a.body!==null && commercialMatch({...a,body:a.body})));
/** Whether a saved answer lets the same lookup be sent once more: it said nothing
 * about the song, or the catalog has moved to `revision` since. Decided only from
 * the journal, so a restart cannot extend the bound. The caller holds a song that
 * has no recording yet, so no upload can be repeated by this. */
export function lookupRepeat(call:{state:string;receipt_json:string|null;started_at:number;catalog_revision:number},now:number,revision=call.catalog_revision):LookupRepeat {
  if(call.state!=="received" || !call.receipt_json) return {kind:"none"};
  const saved=JSON.parse(call.receipt_json) as ProviderResponse;
  if(identificationAnswer(saved)!=="transient" && !outdatedAnswer(saved,call,revision)) return {kind:"none"};
  const attempts=supersededAnswers(saved), delay=LOOKUP_REPEAT_DELAYS_MS[attempts.length];
  if(delay===undefined) return {kind:"exhausted"};
  const at=call.started_at+delay;
  if(now<at) return {kind:"waiting",at};
  return {kind:"due",at,attempts:[...attempts,{startedAt:call.started_at,status:saved.status,contentType:saved.contentType,
    requestId:saved.requestId,bodySha256:saved.bodySha256,body:saved.body.length<=KEPT_BODY&&attempts.filter(a=>a.body!==null).length<KEPT_BODIES?saved.body:null,
    ...(commercialMatch(saved)?{music:true as const}:{})}]};
}
/** The recording a heard file was stored for: by our marker, or by its title. */
export function markedRecording(row:Record<string,unknown>,meta:Record<string,unknown>):string|null {
  if(typeof meta.recording_id==="string") return meta.recording_id;
  const title=typeof row.title==="string"?/^pirate-([0-9a-f]{64})$/.exec(row.title):null;
  return title?`0x${title[1]}`:null;
}
/** A success that lists no music and no file of ours, or only video sound. */
function namesNothing(metadata:unknown) {
  const lists=object(metadata??{});
  return [lists.music??[],lists.custom_files??[]].every(rows=>Array.isArray(rows)&&rows.every(row=>row?.user_defined?.content_type==="video_audio"));
}
/** Only a no-match permits a new enrollment, and a match that names nothing that
 * counts is one. Validate all rows before using any hit. */
export function originalMatches(receipt:ProviderResponse) {
  const body=providerJson(receipt), code=object(body.status).code;
  if(code===1001) return null;
  insist(code===0,"recognition_original_inconclusive",409);
  if(namesNothing(body.metadata)) return null;
  insist(parseAcrResponse(receipt).code===0,"recognition_candidates_invalid",503);
  const metadata=object(body.metadata), privateIds:string[]=[], marks:unknown[]=[];
  let music=false;
  for(const kind of ["music","custom_files"]) {
    const rows=metadata[kind]??[];
    insist(Array.isArray(rows)&&rows.length<=64,"recognition_candidates_invalid",503);
    for(const item of rows) {
      const row=object(item), meta=row.user_defined==null?{}:object(row.user_defined);
      insist(typeof row.acrid==='string'&&row.acrid.trim().length>0,"recognition_candidates_invalid",503);
      if(meta.content_type==='video_audio') continue;
      if(kind==="music") music=true;
      else {privateIds.push(row.acrid);marks.push(markedRecording(row,meta));}
    }
  }
  insist(music||privateIds.length>0,"recognition_original_ambiguous",409);
  return {music,privateIds,marks};
}
/** The private hits that are still a recording of this service. A file that was
 * removed, or was left behind when its song ended, can still be heard for a
 * while. Nothing is published from it, so it stands in nobody's way: neither
 * its author, who posts the song again, nor anybody else. A second file of a
 * recording that is ready counts as that recording. A hit the service does not
 * know at all is kept, and decides nothing. */
export async function standingHits(db:D1Database,namespace:string,hits:{privateIds:string[];marks:unknown[]}) {
  if(!hits.privateIds.length) return [];
  const {results}=await db.withSession("first-primary").prepare(`SELECT CASE
        WHEN k.state<>'deleted' THEN h.value WHEN m.state='ready' THEN m.provider_match_id
        WHEN k.state='deleted' OR m.state='deleted' THEN NULL ELSE h.value END AS id
      FROM json_each(?1) h LEFT JOIN shared_recognition_recordings k ON k.namespace=?2 AND k.provider_match_id=h.value
      LEFT JOIN shared_recognition_recordings m ON m.namespace=?2 AND m.recording_id=json_extract(?3,'$['||h.key||']') ORDER BY h.key`)
    .bind(JSON.stringify(hits.privateIds),namespace,JSON.stringify(hits.marks)).all<{id:string|null}>();
  return [...new Set(results.flatMap(r=>r.id===null?[]:[r.id]))];
}
/** Only one unambiguous private recording can authorize same-creator reuse.
 * The refusal write independently checks every private hit under the gate. */
export async function originalDisposition(store:RecognitionStore,intent:AcceptedIntent,receipt:ProviderResponse) {
  const hits=originalMatches(receipt);
  if(earlierCommercialMatch(receipt)) return "music_match" as const;
  if(!hits) return null;
  const standing=await standingHits(store.database,store.namespace,hits);
  if(!hits.music && !standing.length) return null;
  if(!hits.music && standing.length===1) {
    const r=await store.matched(standing[0]!);
    insist(r,"recognition_original_ambiguous",409);
    if(r.creator_key===intent.creatorKey) return {id:r.recording_id,evidence:hashJson(receipt)};
  }
  return "music_match" as const;
}
