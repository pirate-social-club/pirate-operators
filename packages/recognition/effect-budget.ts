import { insist, integer } from "../community/common.ts";
import type { Recording } from "./model.ts";
import { markCommunity } from "./provider-answers.ts";
import type { RecognitionEffect } from "./worker.ts";
/** The most a signed recognition quota may be, for 10,000,000 songs: each is
 * charged for its upload and its check. It cannot be raised once it is used, and
 * it may only grow here, because a signed quota must stay valid. */
export const RECOGNITION_QUOTA_MAXIMUM = 20_000_000;
/** Pin one finite allowance per namespace/community/effect. No rolling clock,
 * grant hash, restart counter or expiry can replace its original ceiling. */
export function recognitionEffectBudget(db:D1Database,namespace:string,limits:{service:number;community:number}) {
  integer(limits.service,1,RECOGNITION_QUOTA_MAXIMUM);integer(limits.community,1,RECOGNITION_QUOTA_MAXIMUM);
  return async(effect:RecognitionEffect,r:Recording,operation?:string,sourceCommunity?:string)=>{
    insist(r.namespace===namespace,"recognition_namespace_mismatch",403);
    const paid=effect==="upload"||effect==="verify";
    insist(paid===(operation!==undefined&&sourceCommunity!==undefined),"recognition_effect_identity_invalid",500);
    // A look or a removal costs nothing, so a waiting song never uses up the
    // service for all. An upload and a check are charged once for each song, to
    // the community of the exact source they are authorized and sent for.
    if(!paid) return;
    const scopes=[`recognition:${namespace}:effects`,`recognition:${namespace}:${sourceCommunity!}:effects`];
    await db.batch([
      ...scopes.map((scope,i)=>db.prepare('INSERT INTO shared_recognition_quota_limits(scope,ceiling) VALUES(?,?) ON CONFLICT DO NOTHING').bind(scope,i===0?limits.service:limits.community)),
      ...scopes.map(scope=>db.prepare('INSERT INTO shared_recognition_quota_charges(operation_id,scope) VALUES(?,?) ON CONFLICT DO NOTHING').bind(operation!,scope)),
    ]).catch(async error=>{
      // An allowance that only this community has used up is its own obstacle.
      const used=await db.withSession('first-primary').prepare('SELECT (SELECT count(*) FROM shared_recognition_quota_charges WHERE scope=?) AS service,(SELECT count(*) FROM shared_recognition_quota_charges WHERE scope=?) AS community')
        .bind(...scopes).first<{service:number;community:number}>();
      throw used && used.community>=limits.community && used.service<limits.service ? markCommunity(error) : error;
    });
    const rows=await db.withSession('first-primary').prepare('SELECT scope,ceiling FROM shared_recognition_quota_limits WHERE scope IN (?,?)').bind(...scopes).all<{scope:string;ceiling:number}>();
    insist(scopes.every((s,i)=>rows.results.find(r=>r.scope===s)?.ceiling===(i===0?limits.service:limits.community)),"recognition_quota_changed",409);
  };
}
