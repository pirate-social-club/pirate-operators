// Source-only proposed acceptance fixture. UNRUN. Actual handlers/D1/R2/crypto;
// only ACRCloud, IPFS and public-chain transports are explicit simulations.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { communityId, address } from "../packages/community/manifest-core.ts";
import { catalogCommunityFixture } from "./fixtures/recognition-community.ts";
import { runRetainedBatch } from "./community-runtime.ts";
import { recognitionWorker } from "../services/shared-recognition-worker.ts";
import { sharedRecognitionRuntime, type RecognitionWake } from "../services/shared-recognition-runtime.ts";
import { communityFetch, communityQueue, communityScheduled, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import type { CanonicalIntentPorts } from "../packages/recognition/canonical-intent.ts";
import type { CanonicalCommunity } from "../packages/recognition/canonical-community.ts";
import type { RecognitionProfile } from "../packages/recognition/intent.ts";
import type { ManagedCatalogBinding } from "../packages/recognition/provider-binding.ts";
import type { ProviderDeadlineTimer, ProviderTransport } from "../packages/moderation/provider-http.ts";
import type { RecognitionGateAlert } from "../packages/recognition/gate-watch.ts";
import type { RecognitionFailureEvent, RecognitionReservationTimingSink, RecognitionTimingSink } from "../packages/recognition/failure-diagnostics.ts";

export const recognitionOwner=privateKeyToAccount(`0x${"51".repeat(32)}`),otherOwner=privateKeyToAccount(`0x${"52".repeat(32)}`),
  reservationSigner=privateKeyToAccount(`0x${"73".repeat(32)}`);
let recognitionSchemaStatements: Promise<string[]> | undefined;
function loadRecognitionSchema(): Promise<string[]> {
  recognitionSchemaStatements ??= Promise.all(["schema.sql", "operations-schema.sql"].map((file) =>
    readFile(new URL("../packages/recognition/" + file, import.meta.url), "utf8"),
  )).then((files) =>
    files.join("\n")
      .replace(/^--.*$/gm, "")
      .split(/;\s*(?=CREATE\s|$)/)
      .map((v) => v.trim())
      .filter(Boolean),
  );
  return recognitionSchemaStatements;
}

/** providerTimer and wrapProvider are explicit simulations of the deadline clock and provider network. */
export async function reservationFixture(options:{named?:boolean;secondCommunity?:boolean;secondCreator?:typeof recognitionOwner;serviceDatabase?:(db:D1Database)=>D1Database;
  providerTimer?:ProviderDeadlineTimer;diagnostics?:(event:RecognitionFailureEvent)=>void;timingDiagnostics?:RecognitionTimingSink;
  reservationTimingDiagnostics?:RecognitionReservationTimingSink;reservationRequestBudgetMs?:number;
  /** How long a status question is held; answered at once unless set. */
  statusHoldMs?:number;
  gateAlerts?:(alert:RecognitionGateAlert)=>void;
  enrollmentLeaseMs?:number;wrapProvider?:(provider:ProviderTransport)=>ProviderTransport;
  /** The recognition service's clock in milliseconds; the communities keep real time unless clientNow is set. */
  serviceNow?:()=>number;
  clientNow?:()=>number;
  /** How long the grants and the owner's authorization last; one hour unless set. */
  windowSeconds?:number;
  /** The deployed number of new songs a day; read again when the service restarts. */
  dailySongs?:()=>number|undefined}={}) {
  const window=options.windowSeconds===undefined?{}:{grantSeconds:options.windowSeconds,ownerSeconds:options.windowSeconds};
  const hasSecond = options.secondCommunity ?? Boolean(options.secondCreator);
  const mf = new Miniflare({
    modules: true,
    script: "export default {fetch(){throw Error('unused')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
  });
  const schemaStatements = await loadRecognitionSchema();
  const db = await mf.getD1Database("DB");
  await runRetainedBatch(
    db,
    schemaStatements.map((v) => db.prepare(v)),
  );
  const namespace=hashText('fresh-two-community-catalog'),credentials={host:'identify-eu-west-1.acrcloud.com',accessKey:'fixture-key',accessSecret:'fixture-secret'},
    binding:ManagedCatalogBinding={schema:'pirate.managed-recognition-binding/1',namespace,catalogOrigin:'https://api-v2.acrcloud.com',bucketId:'123',projectId:'reviewed-fixture-project',
      identifyHost:credentials.host,accessKeySha256:hashJson({accessKey:credentials.accessKey}),associationEvidenceSha256:hashText('explicit simulated same-project association')},
    publicProfile={schema:'pirate.recognition-profile/1' as const,namespace,origin:'https://recognition.example',signer:reservationSigner.address.toLowerCase(),providerBindingSha256:hashJson(binding)},
    profile:RecognitionProfile={...publicProfile,sha256:hashJson(publicProfile)},journal={epoch:hashText('retained fixture journal epoch'),restoreAnchorSha256:hashText('explicit fresh empty fixture admission')};
  // Explicit fresh installation identity, not a ready recording/publication seed.
  await db.prepare('INSERT INTO shared_recognition_installation VALUES(?,?,?,?)').bind(namespace,profile.sha256,journal.epoch,journal.restoreAnchorSha256).run();
  const communities=new Map<string,CanonicalIntentPorts>(),communityOverrides=new Map<string,CanonicalCommunity>(),wakes:RecognitionWake[]=[],sends:Array<{wake:RecognitionWake;delaySeconds:number}>=[],files=new Map<string,Record<string,unknown>>(),
    flags={outage:false,indexing:false,lostIdentify:false,lostUpload:false,lostDelete:false,ambiguous:false,loseReserveAck:false,loseBindAck:false,loseCommitAck:false,unknownBeforeUpload:false,loseReserveBeforeService:false,inconclusive:false,queueOutage:false},
    counts={identifies:0,uploads:0,deletes:0,lookups:0},requests:Array<ReturnType<Request["clone"]>>=[],withdrawn=new Set<string>(),
    responses:Array<{path:string;status:number;body:string}>=[];
  let runtime:ReturnType<typeof sharedRecognitionRuntime>;
  const worker = recognitionWorker([], () => runtime);
  const workerEnv = {} as Parameters<typeof worker.fetch>[1];
  const dispatch = (batch: Parameters<typeof runtime.queue>[0]) => options.named
    ? worker.queue(batch as Parameters<typeof worker.queue>[0], workerEnv)
    : runtime.queue(batch);
  const transport=async(request:Request)=>{
    requests.push(request.clone());const path=new URL(request.url).pathname;
    if(path==='/v1/reservations'&&flags.loseReserveBeforeService) {
      flags.loseReserveBeforeService=false;throw Error('simulated transport loss before central received the original');
    }
    const response = options.named
      ? await worker.fetch(request as Parameters<typeof worker.fetch>[0], workerEnv)
      : await runtime.fetch(request);
    responses.push({path,status:response.status,body:await response.clone().text()});
    if((path==='/v1/reservations'&&flags.loseReserveAck)||(path.endsWith('/bind')&&flags.loseBindAck)||(path.endsWith('/commit')&&flags.loseCommitAck)) {
      flags.loseReserveAck=flags.loseBindAck=flags.loseCommitAck=false;throw Error('simulated lost central acknowledgement');
    }
    return response;
  };
  const a = await catalogCommunityFixture(profile, transport, {}, {
    named: options.named,
    ownerWallet: recognitionOwner.address,
    now: options.clientNow,
    ...window,
  });
  const communityFixtures = [a];
  if (hasSecond) {
    const registry = address(`0x${"8".repeat(40)}`);
    const b = await catalogCommunityFixture(profile, transport, {}, {
      named: options.named,
      ownerWallet: (options.secondCreator ?? recognitionOwner).address,
      publisherAccount: privateKeyToAccount(`0x${"62".repeat(32)}`),
      community: {
        communityId: communityId(6343, registry),
        registry,
        directory: a.configuration.directory,
        origin: "https://second-community.example",
      },
      now: options.clientNow,
      ...window,
    });
    communityFixtures.push(b);
  }
  for (const fixture of communityFixtures) {
    communities.set(fixture.configuration.communityId, fixture.canonicalPorts);
  }
  // The service's own registration grant for each community; tests may narrow an entry.
  const grants = new Map(communityFixtures.map((f) => [f.configuration.communityId, { validFrom: f.grant.validFrom, expiresAt: f.grant.expiresAt }]));
  const provider={async request(request:Request) {
    const url=new URL(request.url);
    if(url.hostname.startsWith('identify-')) {
      counts.identifies++;
      if(flags.outage)return new Response(null,{status:503});
      if(flags.lostIdentify)throw Error('simulated unknown identify effect');
      const first=[...files.values()][0];
      if(flags.inconclusive)return Response.json({status:{code:1001}});
      return first&&!flags.indexing?Response.json({status:{code:0},metadata:{custom_files:[{acrid:first.acr_id},...(flags.ambiguous?[{acrid:'conflict'}]:[])]}}):Response.json({status:{code:1001}});
    }
    if(flags.outage)return new Response(null,{status:503});
    if(request.method==='POST') {
      counts.uploads++;
      if(flags.unknownBeforeUpload)throw Error('simulated crash after intent before upload effect');
      const form=await request.formData(),title=String(form.get('title')),
        row={id:counts.uploads,bucket_id:123,title,acr_id:`custom-${counts.uploads}`,state:1,user_defined:JSON.parse(String(form.get('user_defined')))};
      files.set(title,row);if(flags.lostUpload)throw Error('simulated upload effect before lost receipt');
      return Response.json({data:row});
    }
    if(request.method==='DELETE') {
      counts.deletes++;for(const [key,row]of files)if(String(row.id)===url.pathname.split('/').at(-1))files.delete(key);
      if(flags.lostDelete)throw Error('simulated lost delete receipt');return new Response(null,{status:204});
    }
    counts.lookups++;
    return Response.json({data:[...files.values()].filter(r=>r.title===url.searchParams.get('search')).map(r=>flags.indexing?{...r,state:0}:r),next_page_url:null});
  }};
  let nextSign:(()=>Promise<void>)|null=null;
  const signer:PrivateKeyAccount={...reservationSigner,async signTypedData(parameters) {const hook=nextSign;nextSign=null;await hook?.();return reservationSigner.signTypedData(parameters);}};
  const liveCommunities: ReadonlyMap<string, CanonicalIntentPorts | CanonicalCommunity> = {
    get: (id: string) => communityOverrides.get(id) ?? communities.get(id),
    has: (id: string) => communityOverrides.has(id) || communities.has(id),
    get size() { return new Set([...communities.keys(), ...communityOverrides.keys()]).size; },
    forEach: (cb, thisArg) => {
      for (const [k, v] of liveCommunities.entries()) cb.call(thisArg, v, k, liveCommunities);
    },
    entries: () => {
      const merged = new Map<string, CanonicalIntentPorts | CanonicalCommunity>(communities);
      for (const [k, v] of communityOverrides) merged.set(k, v);
      return merged.entries();
    },
    keys: () => new Set([...communities.keys(), ...communityOverrides.keys()]).values(),
    values: () => {
      const merged = new Map<string, CanonicalIntentPorts | CanonicalCommunity>(communities);
      for (const [k, v] of communityOverrides) merged.set(k, v);
      return merged.values();
    },
    [Symbol.iterator]() { return this.entries(); },
  };
  const build=()=>{
    return sharedRecognitionRuntime({db:options.serviceDatabase?.(db)??db,profile,binding,credentials,catalogToken:'explicit-fixture-token',signer,communities:liveCommunities,grants,now:options.serviceNow,
    quotas:{service:100,community:60},dailySongs:options.dailySongs?.(),journal,queue:{send:async(message,options)=>{if(flags.queueOutage)throw Error('simulated queue outage');wakes.push(message);sends.push({wake:message,delaySeconds:options?.delaySeconds??0});}},providerTransport:options.wrapProvider?.(provider)??provider,
    providerTimer:options.providerTimer,diagnostics:options.diagnostics,gateAlerts:options.gateAlerts,timingDiagnostics:options.timingDiagnostics,
    reservationTimingDiagnostics:options.reservationTimingDiagnostics,reservationRequestBudgetMs:options.reservationRequestBudgetMs,statusHoldMs:options.statusHoldMs??0,enrollmentLeaseMs:options.enrollmentLeaseMs,
    withdrawal:async(_ports,p)=>{
      assert.ok(withdrawn.has(p.communityId+":"+p.postId),"explicit simulated canonical chain withdrawal required");
      return hashJson({withdrawn:p.postId,revision:p.publicationRevision});
    }});
  };
  runtime=build();
  const apps = communityFixtures.map((f, index) => {
    const deployment={...firstSong,origin:f.configuration.app.origin,managedOrigin:f.ports.managed.origin,
      directoryProfile:{...firstSong.directoryProfile,communityId:f.configuration.communityId,registry:f.configuration.registry,directory:f.configuration.directory},
      posts:{...f.posts.profile,deploymentBlock:f.posts.profile.deploymentBlock.toString()}},queue:string[]=[],
      env={DB:f.community.db,MEDIA:f.community.media,JOBS:{send:async(m:{jobId:string})=>{queue.push(m.jobId);}},ASSETS:{fetch:async()=>new Response('fixture asset')},
        COMMUNITY_NAME:'Fixture',PLAN_ID:firstSong.planId,APPLICATION_PROFILE_HASH:hashText('fixture application'),COMMUNITY_PUBLISHER_PRIVATE_KEY:`0x${'11'.repeat(32)}`,OWNER_GRANT_JSON:JSON.stringify(f.grant)} as unknown as CommunityEnv,
      ports:CommunityDependencies={deployment,configuration:f.current,verifyLogin:verifyLoginOffline,creatorHealth:async()=>{throw Error('creator service forbidden');},releaseRuntime:()=>f.ports,
        publicReads:{client:f.posts.client,profile:f.posts.profile,transport:f.managed.service.pinTransport}},
      call=(path:string,init:RequestInit={})=>communityFetch(new Request(deployment.origin+path,init),env,ports);
    const signIn=async(account=index===1?(options.secondCreator??recognitionOwner):recognitionOwner)=>{
      const challenge=await (await call('/api/auth/challenge',{method:'POST',headers:{origin:deployment.origin,'content-type':'application/json'},body:JSON.stringify({address:account.address})})).json() as {id:string;message:string};
      const response=await call('/api/auth/verify',{method:'POST',headers:{origin:deployment.origin,'content-type':'application/json'},body:JSON.stringify({id:challenge.id,signature:await account.signMessage({message:challenge.message})})});
      assert.equal(response.status,200,await response.clone().text());
      const cookie=response.headers.get('set-cookie')!.split(';')[0]!,session=await (await call('/api/session',{headers:{cookie}})).json() as {csrf:string};
      return {cookie,write:(path:string,method:string,body:BodyInit,headers:Record<string,string>={})=>call(path,{method,body,headers:{cookie,origin:deployment.origin,'x-csrf-token':session.csrf,...headers}})};
    };
    return {f,env,ports,call,signIn,queue,async deliver(id:string){let outcome='';await communityQueue({messages:[{body:{jobId:id},ack:()=>{outcome='ack';},retry:()=>{outcome='retry';}} as unknown as Message<{jobId:string}>]},env,ports);return outcome;},
      recover:()=>communityScheduled(env,ports)};
  });
  return {db,profile,binding,communities,communityOverrides,grants,apps,wakes,sends,flags,counts,requests,responses,files,
    withdrawOnChain:(community:string,postId:string)=>{withdrawn.add(community+":"+postId);},
    collectorConfiguration:(id:string)=>runtime.collectorConfiguration(id),
    fetch:transport,beforeSign:(hook:()=>Promise<void>)=>{nextSign=hook;},async deliverShared(){const message=wakes.shift();if(!message)return;await dispatch({messages:[{body:message,ack(){},retry(){wakes.push(message);}} as unknown as Message<RecognitionWake>]});},
    /** One queue run of a reservation through the actual queue entrypoint; a failure is logged and retried later, not thrown. */
    runShared:(reservationId:string,message:Partial<Message<RecognitionWake>>={})=>dispatch({messages:[{body:{kind:'reservation',reservationId},ack(){},retry(){},...message} as unknown as Message<RecognitionWake>]}),
    /** One queue run of a recording through the actual queue entrypoint; a failure is logged, not thrown. */
    runRecording:(recordingId:string)=>dispatch({messages:[{body:{kind:'recording',recordingId},ack(){},retry(){}} as unknown as Message<RecognitionWake>]}),
    recoverShared:()=>runtime.scheduled(),restart:()=>{runtime=build();},
    dispose:async()=>{for(const f of communityFixtures)await f.dispose();await mf.dispose();}};
}
export type ReservationFixture=Awaited<ReturnType<typeof reservationFixture>>;
