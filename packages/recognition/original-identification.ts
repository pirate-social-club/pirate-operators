import { sha256 } from "viem";
import { hashJson, insist, object } from "../community/common.ts";
import { identifyMp3, parseAcrResponse, type AcrCredentials } from "../moderation/acrcloud.ts";
import { atStage, atStageSync } from "../moderation/failure-stage.ts";
import { providerFetch, providerJson, type ProviderDeadlineTimer, type ProviderResponse, type ProviderTransport } from "../moderation/provider-http.ts";
import type { RecognitionWindow } from "./canonical-intent.ts";
import type { AcceptedIntent } from "./intent.ts";
import type { RecognitionStore } from "./store.ts";
/** Raw receipt is durably retained by identifyMp3's receipt callback before interpretation. */
export interface OriginalIdentification {
  /** beforeSend runs as the freshness and final freshness checks. journal
   * records the call just before the provider request, and release undoes it
   * only when the request provably never reached the transport. */
  identify(intent:AcceptedIntent,operationId:string,received:(receipt:ProviderResponse)=>Promise<void>,beforeSend:()=>Promise<void>,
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
        await atStage("freshness",beforeSend);
        window=await atStage("authorization",()=>options.authorize(p,id));
        await atStage("final_freshness",beforeSend);
        atStageSync("authorization_window",inside);
      },
      commit:()=>atStage("journal_dispatch",journal.dispatching),
      handoff:()=>atStageSync("handoff_window",inside),
      release:()=>atStage("journal_release",journal.release)});
  }};
}
/** Only a raw no-match permits a new enrollment. The adapter's video-only
 * fallback is not a no-match here. Validate all rows before using any hit. */
export function originalMatches(receipt:ProviderResponse) {
  const body=providerJson(receipt), code=object(body.status).code;
  if(code===1001) return null;
  insist(code===0,"recognition_original_inconclusive",409);
  insist(parseAcrResponse(receipt).code===0,"recognition_candidates_invalid",503);
  const metadata=object(body.metadata), privateIds:string[]=[];
  let music=false;
  for(const kind of ["music","custom_files"]) {
    const rows=metadata[kind]??[];
    insist(Array.isArray(rows)&&rows.length<=64,"recognition_candidates_invalid",503);
    for(const item of rows) {
      const row=object(item), meta=row.user_defined==null?{}:object(row.user_defined);
      insist(typeof row.acrid==='string'&&row.acrid.trim().length>0,"recognition_candidates_invalid",503);
      if(meta.content_type==='video_audio') continue;
      if(kind==="music") music=true;
      else privateIds.push(row.acrid);
    }
  }
  insist(music||privateIds.length>0,"recognition_original_ambiguous",409);
  return {music,privateIds};
}
/** Only one unambiguous private recording can authorize same-creator reuse.
 * The refusal write independently checks every private hit under the gate. */
export async function originalDisposition(store:RecognitionStore,intent:AcceptedIntent,receipt:ProviderResponse) {
  const hits=originalMatches(receipt);
  if(!hits) return null;
  if(!hits.music && hits.privateIds.length===1) {
    const r=await store.matched(hits.privateIds[0]!);
    insist(r,"recognition_original_ambiguous",409);
    if(r.creator_key===intent.creatorKey) return {id:r.recording_id,evidence:hashJson(receipt)};
  }
  return "music_match" as const;
}
