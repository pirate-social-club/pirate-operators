// Integration companion to community-live-api.test.ts. Synthetic session, receipt and Bee wire.
// No fixed stamp, provider account, payment, chain client or application overrides.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { keccak256, toHex, type Hex } from "viem";
import { LIVE_BROADCAST_VERSION, type LiveBroadcastView } from "../packages/community/live.ts";
import type { LiveStartAdmission } from "../services/community-live-start.ts";
import type { HostCapture } from "../services/community-live-health.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const sha = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
const word = (s: string) => "0x" + sha(bytes(s));
const origin = "https://paid-bee.invalid";
const hostWallet = "0x" + "11".repeat(20), owner = "0x" + "22".repeat(20), payer = "0x" + "33".repeat(20);
const order = word("order");
const batch = keccak256(("0x" + payer.slice(2).padStart(64, "0") + order.slice(2)) as Hex);
const index = (n: number) => n.toString(16).padStart(16, "0");
const time = (n: number) => new Date(1_800_000_000_000 + 2_000*n).toISOString();
const segment = (n: number) => "segment-" + n + ".m4s";
const manifest = (n: number, end = false) =>
  '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n' +
  Array.from({length:n}, (_,i) => "#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:" + time(i+1) + "\n" + segment(i+1) + "\n").join("") +
  (end ? "#EXT-X-ENDLIST\n" : "");
function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
async function until(condition: () => boolean | Promise<boolean>) {
  // Only bounds a hang. A lease test can hold Date.now still, so use the monotonic clock.
  const limit = performance.now() + 60_000;
  while (!(await condition())) {
    assert.ok(performance.now() < limit, "publication did not reach the required state");
    await pause(15);
  }
}

// Wire format as in harness/live-demo.ts. Exercise the SDK's file, SOC and
// specific-index reads. Fail closed on any unrecognized HTTP request.
function beeFixture() {
  const files = new Map<string, Uint8Array>(), chunks = new Map<string, Uint8Array>();
  const feeds: Uint8Array[] = [], started: string[] = [], ack: string[] = [];
  // Everything a feed POST puts on the wire: signer, slot, signature and body.
  const history: string[] = [], wire: string[] = [];
  const control = {
    beforeFile: async (_digest: string, _signal: AbortSignal): Promise<Response|void> => {},
    beforeFeedAck: async (_index: number) => {},
    soc: async (_signal: AbortSignal, commit:()=>Promise<Response>) => commit(),
    beforeChunk: async (): Promise<Response|void> => {},
    beforeFeed: async (): Promise<Response|void> => {},
    beforeObject: async (): Promise<Response|void> => {},
    external: 0, unexpected: 0, badBatch: 0, active: 0, peak: 0, exactReads: 0, searches: 0, hideChunks:false,
  };
  const missing = () => Response.json({ message:"not found", code:404 }, {status:404});
  const send: typeof fetch = async (resource, init) => {
    const request = new Request(resource, init);
    const url = new URL(request.url);
    const refuse = (): never => { control.unexpected++; throw new Error("outside Bee fixture"); };
    if (url.origin !== origin) return refuse();
    if (request.method === "POST") {
      if (request.headers.get("swarm-postage-batch-id")?.replace(/^0x/,"") !== batch.slice(2)) {
        control.badBatch++;
        return refuse();
      }
      const body = new Uint8Array(await request.arrayBuffer());
      const reference = sha(body);
      if (url.pathname === "/bzz") {
        started.push(reference);
        control.active++;
        control.peak = Math.max(control.peak, control.active);
        try {
          const override = await control.beforeFile(reference, init?.signal ?? request.signal);
          if (override) return override;
          files.set(reference, body);
          ack.push(reference);
        } finally { control.active--; }
      } else if (url.pathname.startsWith("/soc/")) {
        const [, , signer, id] = url.pathname.split("/");
        const signature = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
        if (!signer || !id || !/^[a-f0-9]{130}$/i.test(signature)) return refuse();
        const address = keccak256(("0x" + id + signer) as Hex).slice(2);
        wire.push([signer,id,signature,sha(body)].join("/"));
        // Keep the caller's signal alive through a delayed reply. The
        // temporary Request can be collected after its body has been read.
        return control.soc(init?.signal ?? request.signal,async()=>{
          if (chunks.has(address)) return refuse();
          chunks.set(address, new Uint8Array(Buffer.concat([Buffer.from(id+signature,"hex"),body])));
          const payload = body.slice(8);
          feeds.push(payload);
          const text = new TextDecoder().decode(payload);
          const rendered = text.startsWith("#EXTM3U") ? text :
            new TextDecoder().decode(files.get(JSON.parse(text).reference));
          history.push(rendered);
          await control.beforeFeedAck(feeds.length - 1);
          return Response.json({ reference }, {status:201});
        });
      } else return refuse();
      return Response.json({ reference }, { status:201 });
    }
    if (request.method !== "GET") return refuse();
    if (url.pathname.startsWith("/feeds/")) {
      control.searches++;
      const fault = await control.beforeFeed();
      if (fault) return fault;
      // Each broadcast has its own topic. Follow its slots from the first one.
      const [, , signer, topic] = url.pathname.split("/");
      let next = 0, latest: Uint8Array | undefined;
      for (;; next++) {
        const id = keccak256(("0x" + topic + index(next)) as Hex).slice(2);
        const chunk = chunks.get(keccak256(("0x" + id + signer) as Hex).slice(2));
        if (!chunk) break;
        latest = chunk;
      }
      if (!latest) return missing();
      // A slot holds a 32-byte id, a 65-byte signature and an 8-byte span before its payload.
      return new Response(latest.slice(105), {headers:{
        "content-type":"application/octet-stream", "swarm-feed-index":index(next-1),
        "swarm-feed-index-next":index(next),
      }});
    }
    const [, kind, key] = url.pathname.split("/");
    if ((kind !== "bzz" && kind !== "chunks") || !key) return refuse();
    if (kind === "chunks") {
      control.exactReads++;
      const fault = await control.beforeChunk();
      if (fault) return fault;
      if (control.hideChunks) return missing();
    } else {
      const fault = await control.beforeObject();
      if (fault) return fault;
    }
    const value = (kind === "bzz" ? files : chunks).get(key);
    return value ? new Response(value.slice(), {headers:{"content-type":"application/octet-stream"}}) : missing();
  };
  return { files, chunks, feeds, history, wire, control, send, started, ack };
}

// Install the fixture before loading Bee. Even a module that caches fetch
// must dispatch to the current test's isolated ledger or refuse.
let active: ReturnType<typeof beeFixture> | undefined;
const denyOutsideFixture: typeof fetch = (...args) => {
  if (!active) throw new Error("no Bee fixture");
  active.control.external++;
  return active.send(...args);
};
async function start(t: TestContext, beforePut?: (key:string)=>Promise<void>, observe: (db:D1Database)=>D1Database = db=>db) {
  const bee = beeFixture();
  const originalFetch = globalThis.fetch;
  assert.equal(active,undefined);
  active = bee;
  globalThis.fetch = denyOutsideFixture;
  const pending = new Set<Promise<unknown>>();
  const release: (()=>void)[] = [];
  const close: (()=>void)[] = [];
  let dispose: (()=>Promise<void>) | undefined;
  t.after(async () => {
    try {
      for (const done of release) done();
      for (const stop of close) stop();
      await Promise.allSettled([...pending]);
      await dispose?.();
      assert.equal(bee.control.badBatch,0);
      assert.equal(bee.control.unexpected,0);
    } finally { active=undefined; globalThis.fetch=originalFetch; }
  });
  const { createSwarmLiveTransport } = await import("../services/community-live-swarm.ts");
  const { checkedPurchase } = await import("../services/community-live-start.ts");
  const { communityRuntime } = await import("./community-runtime.ts");
  const runtime = await communityRuntime({profiles:true});
  dispose = async () => { await runtime.dispose(); };
  const db = observe(runtime.db), media = beforePut ? new Proxy(runtime.media, {
    get(bucket,key) {
      if(key==="put") return async (...args:Parameters<R2Bucket["put"]>)=>{
        await beforePut(args[0]);
        return bucket.put(...args);
      };
      const property=Reflect.get(bucket,key);
      return typeof property==="function" ? property.bind(bucket) : property;
    },
  }) : runtime.media;
  const now = Date.now();
  const binding = {communityId:word("community"), setupId:"", accountId:crypto.randomUUID(), hostWallet};
  const receipt:LiveStartAdmission={owner, async read(scope) {
    assert.deepEqual(scope,binding);
    return {chainId:100,finalized:true,community:scope.communityId,setup:keccak256(toHex(JSON.stringify(
      [scope.communityId,scope.setupId]))),accountId:scope.accountId,hostWallet,owner,payer,order,
      total:"1",tx:word("transaction"),batch,verifiedAt:now,observedAt:now,fundedUntilMs:now+3_600_000};
  }};
  const config = {paidOwner:owner,hostWallet,nodeUrl:origin,gatewayUrl:origin,feedPrivateKey:sha(bytes("public test fixture only"))};
  function worker() {
    const transport = createSwarmLiveTransport(db,media,config,{
      recoverOnStart:false,waitUntil(p){pending.add(p);void p.then(()=>pending.delete(p),()=>pending.delete(p));},
    });
    close.push(()=>transport.close());
    return transport;
  }
  const transport = worker();
  const { communityLiveApi } = await import("../services/community-live.ts");
  const { hashText } = await import("../packages/community/common.ts");
  const context={communityId:binding.communityId as Hex,origin:"https://community.invalid"};
  const session=sha(bytes("test session")),csrf=sha(bytes("test csrf")),bindingId=crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
      .bind(binding.accountId,word("author"),now),
    db.prepare("INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) "+
      "VALUES(?,?,'moss',6343,?,?)").bind(bindingId,binding.accountId,hostWallet,now),
    db.prepare("INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) "+
      "VALUES(?,?,?,?,?,?,?)").bind(hashText(session),binding.communityId,context.origin,binding.accountId,bindingId,csrf,now+30*86_400_000),
  ]);
  const env={DB:db,MEDIA:media,LIVE_HOST_WALLET:hostWallet,LIVE_PAID_OWNER:owner,
    LIVE_SWARM_NODE_URL:origin,LIVE_SWARM_GATEWAY_URL:origin,LIVE_SWARM_FEED_PRIVATE_KEY:config.feedPrivateKey};
  const capture=crypto.randomUUID();
  const reply=(value:unknown,status=200)=>Response.json(value,{status});
  const authority=(liveTransport:typeof transport)=>async()=>({
    get config(): never { throw new Error("unexpected config access"); }, ports:{liveTransport},
  });
  const headers={origin:context.origin,cookie:"__Host-community_session="+session,
    "x-csrf-token":csrf,"content-type":"application/json"};
  const setup=await communityLiveApi(new Request(context.origin+"/api/live/setup",{
    method:"POST",headers,body:JSON.stringify({requestId:crypto.randomUUID(),title:"fixture"}),
  }),env,context,reply,authority(worker()),Date.now,receipt);
  assert.ok(setup);
  assert.equal(setup.status,201);
  binding.setupId=(await setup.json() as {setup:{id:string}}).setup.id;
  const paidAdmission=await checkedPurchase(receipt,binding,Date.now);
  const go=(epoch=capture,port=worker())=>communityLiveApi(new Request(context.origin+"/api/live/setup/"+binding.setupId+"/go-live",{
    method:"POST",headers:{...headers,"x-live-capture":epoch},
  }),env,context,reply,authority(port),Date.now,receipt);
  const created=await go();
  assert.ok(created);
  assert.equal(created.status,201);
  const view=(await created.json() as {broadcast:LiveBroadcastView}).broadcast;
  assert.equal(view.mediaTransport,"swarm");
  assert.equal(view.schema,LIVE_BROADCAST_VERSION);
  assert.ok(!("paidAdmission" in view) && !("hostCapture" in view));
  const id=view.id,scope=[view.communityId,id] as const;
  const retry=await go();
  assert.ok(retry);
  assert.equal(retry.status,200);
  assert.equal((await retry.json() as {broadcast:LiveBroadcastView}).broadcast.id,id);
  assert.equal(bee.started.length+bee.feeds.length,0);
  async function state(){
    const r=await db.prepare("SELECT revision,admission_state,broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
      .bind(...scope).first<{revision:number;admission_state:string;broadcast_json:string}>();
    assert.ok(r);
    const current=JSON.parse(r.broadcast_json) as LiveBroadcastView & {paidAdmission:typeof paidAdmission;hostCapture:HostCapture};
    assert.deepEqual(current.paidAdmission,paidAdmission);
    return {revision:r.revision,admission:r.admission_state,current};
  }
  const journal=async()=> (await transport.journal!(view)).events;
  // Direct route calls use the stock account lookup, origin, CSRF, paid binding,
  // capture fence, base object put, journal and admission. No HTTP server.
  async function route(suffix:string,content:string,port:typeof transport,epoch:string,headers:Record<string,string>={}) {
    const upload=suffix.startsWith("/file/");
    const request=new Request(context.origin+"/api/live/broadcast/"+id+suffix,{
      method:upload?"PUT":"POST",body:content,headers:{
        origin:context.origin,cookie:"__Host-community_session="+session,"x-csrf-token":csrf,
        "content-length":String(bytes(content).length),"x-live-capture":epoch,
        "content-type":upload?"application/octet-stream":"application/json",...headers,
      }});
    const response=await communityLiveApi(request,env,context,reply,authority(port));
    assert.ok(response);
    assert.equal(response.status,upload?201:200);
    const result=await response.json() as {broadcast?:LiveBroadcastView};
    if(upload) assert.deepEqual(result,{stored:true});
    return result;
  }
  async function put(path:string,content=path,port=transport,epoch:{id:string}={id:capture},at=Date.now()){
    const n=Number(/^segment-(\d+)\.m4s$/.exec(path)?.[1]);
    await route("/file/"+path,content,port,epoch.id,{
      "x-live-capture-completed-at-ms":String(at),...(n?{"x-live-segment-timing":"2,"+time(n)}:{})});
  }
  const play=(n:number,end=false)=>put("live.m3u8",manifest(n,end));
  const gate=(limitMs=15_000)=>{
    const g=latch();
    const timer=limitMs===Infinity ? undefined : setTimeout(g.release,limitMs);
    const done=()=>{clearTimeout(timer);g.release();};
    release.push(done);
    return {promise:g.promise,release:done};
  };
  async function drain(){
    await until(()=>!pending.size);
    await transport.drain(view);
    await until(()=>!pending.size);
  }
  async function interrupt(age:number) {
    await db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) "+
      "WHERE community_id=? AND broadcast_id=? AND admission_state='live'").bind(Date.now()-age,...scope).run();
    return state();
  }
  assert.equal((await state()).admission,"preparing");
  const { withInstalledPaidLive } = await import("../services/live-paid-runtime.ts");
  function installed(rejectRegistration=false, fetchImpl: Parameters<typeof withInstalledPaidLive>[4] =
    async()=>{throw new Error("unexpected issuer read");}){
    type Installed=Parameters<typeof withInstalledPaidLive>;
    const jobs:Promise<unknown>[]=[];
    const ctx={ waitUntil(p:Promise<unknown>) {
      if (rejectRegistration) throw new Error("fixture registration refused");
      jobs.push(p);
      pending.add(p);
      void p.then(()=>pending.delete(p),()=>pending.delete(p));
    }};
    const requestEnv={...env,LIVE_PAID_RPC_A:"https://rpc-a.invalid",LIVE_PAID_RPC_B:"https://rpc-b.invalid",
      LIVE_WAIT_UNTIL:(p:Promise<unknown>)=>ctx.waitUntil(p)};
    const ports=withInstalledPaidLive("/api/live/broadcast/"+id+"/file/",requestEnv as unknown as Installed[1],
      {deployment:{schema:"pirate.community-deployment/2",origin:context.origin,
        directoryProfile:{communityId:context.communityId,installationId:word("installation")}}} as unknown as Installed[2],
      ()=>({} as ReturnType<Installed[3]>),fetchImpl);
    const writer=ports.releaseRuntime?.({} as Parameters<Installed[3]>[0]).liveTransport;
    assert.ok(writer);
    close.push(()=>writer.close());
    return {writer,jobs,quote:()=>ports.liveOrderQuote!({...binding,owner,payer})};
  }
  async function recoverScheduled(){
    const cold=createSwarmLiveTransport(db,media,config,{recoverOnStart:false,releaseRecoveredLease:true});
    try { await cold.recover(); } finally { cold.close(); }
  }
  const viewer=(path:string,port:typeof transport,method="GET",clock=Date.now)=>communityLiveApi(
    new Request(context.origin+"/api/public/live/"+view.postId+"/"+path,{method}),env,context,reply,authority(port),clock);
  return {env,viewer,config,go,recoverScheduled,installed,route,bee,db,media,view,scope,capture,transport,worker,put,play,state,journal,drain,gate,interrupt};
}
const errorCode = (code:string) => (error:unknown) => (error as {code?:string})?.code===code;
const uri = (content:string) => origin+"/bzz/"+sha(bytes(content))+"/";

type Fixture = Awaited<ReturnType<typeof start>>;
const digest = (n:number) => sha(bytes(segment(n)));
const render = (source:string) => source.replace(/init\.m4s|segment-\d+\.m4s/g, uri);
const snapshots = async (f:Fixture) => (await f.journal()).filter(r=>r.kind==="playlist");
async function checkVersion(f:Fixture, row:{sequence:number;path:string;ingestSha256?:string}, content:string) {
  const key = "live/"+f.view.communityId+"/broadcast/"+f.view.id+"/swarm-version/"+
    String(row.sequence).padStart(8,"0")+"/"+row.path;
  const object = await f.media.get(key);
  assert.ok(object);
  assert.equal(await object.text(),content);
  assert.equal(object.customMetadata?.ingestsha256,sha(bytes(content)));
  assert.equal(row.ingestSha256,sha(bytes(content)));
  if (row.path.startsWith("segment-")) assert.equal(object.customMetadata?.orderedsegment,"1");
}
async function replay(f:Fixture, expected:string, capture:string=f.capture) {
  const cold = f.worker();
  const result=await f.route("/end","{}",cold,capture);
  assert.equal(result.broadcast?.state,"ended");
  assert.equal((await f.state()).admission,"ended");
  const actual = await cold.readPlaylist(f.view);
  assert.deepEqual(actual,bytes(expected));
  const latest = (await snapshots(f)).at(-1)!;
  assert.equal(latest.status,"confirmed");
  assert.equal(latest.feedIndex,index(f.bee.feeds.length-1));
  assert.equal(latest.payloadSha256,sha(f.bee.feeds.at(-1)!));
  const seal=await f.db.prepare("SELECT final_sequence,final_feed_index,final_payload_sha256 FROM live_swarm_publications "+
    "WHERE community_id=? AND broadcast_id=?").bind(...f.scope).first();
  assert.deepEqual({...seal},{final_sequence:latest.sequence,final_feed_index:latest.feedIndex,
    final_payload_sha256:latest.payloadSha256});
  assert.ok(f.bee.control.exactReads>0);
}

test("paid publication: 5.5 s Bee media delay, reversed ACKs and absent intermediate playlist",async t=>{
  const f=await start(t), hold=f.gate();
  await f.put("init.m4s");
  await f.drain();
  const {bee}=f;
  bee.control.beforeFile=async key=>{
    if(key===digest(1)) await Promise.all([hold.promise,pause(5500)]);
  };
  await f.put(segment(1));
  await until(()=>bee.started.includes(digest(1)));
  await f.play(1);
  await f.put(segment(2));
  await f.put(segment(3));
  await f.play(3); // The browser never emitted a playlist through 2.
  await until(async()=> (await f.journal()).filter(r=>r.kind==="media" && r.status==="confirmed").length===3);
  assert.ok(bee.control.peak>=2 && bee.control.peak<=8);
  assert.equal(bee.ack.includes(digest(1)),false);
  assert.equal(bee.feeds.length,0);
  assert.equal((await f.state()).admission,"preparing");
  hold.release();
  await f.drain();
  assert.equal(bee.ack.at(-1),digest(1));
  assert.deepEqual(bee.history,[render(manifest(3))]);
  assert.deepEqual((await snapshots(f)).map(r=>[r.status,r.feedIndex]),[["skipped",undefined],["confirmed",index(0)]]);
  assert.equal((await f.state()).admission,"live");
  await f.play(3,true);
  await f.drain();
  await replay(f,render(manifest(3,true)));
  assert.deepEqual(await f.transport.readMedia(f.view,segment(2)),bytes(segment(2)));
  assert.equal(bee.started.length,4);
  assert.equal(bee.feeds.length,2);
  await assert.rejects(f.put(segment(4)),errorCode("live_broadcast_ended"));
});

test("paid feed: lost SOC response preserves intent while later unslotted snapshots coalesce",async t=>{
  const f=await start(t), blocked=f.gate();
  const {bee}=f;
  bee.control.beforeFeedAck=async slot=>{
    if(slot===0){await blocked.promise;throw new Error("fixture_lost_soc_reply");}
  };
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await until(()=>bee.feeds.length===1);
  const first=(await snapshots(f))[0]!;
  assert.equal(first.status,"uploading");
  assert.equal(first.feedIndex,index(0));
  assert.equal(first.payloadSha256,sha(bee.feeds[0]!));
  await f.put(segment(2));
  await f.play(2);
  await f.put(segment(3));
  await f.put(segment(4));
  await f.play(4);
  await until(async()=> (await f.journal()).filter(r=>r.kind==="media" && r.status==="confirmed").length===5);
  assert.equal(bee.feeds.length,1);
  assert.equal((await f.state()).admission,"preparing");
  blocked.release();
  await f.drain();
  assert.ok(bee.control.exactReads>=1);
  assert.deepEqual(bee.history,[render(manifest(1)),render(manifest(4))]);
  const rows=await snapshots(f);
  assert.deepEqual(rows.map(r=>[r.status,r.feedIndex]),[
    ["confirmed",index(0)],["skipped",undefined],["confirmed",index(1)]]);
  assert.equal(rows[0]!.payloadSha256,first.payloadSha256);
  assert.equal((await f.state()).admission,"live");
  await Promise.all(rows.map((row,i)=>checkVersion(f,row,manifest([1,2,4][i]!))));
});

test("paid D1 admission: reordered requests, idempotent retries and immutable winning versions",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.drain();
  const second=f.put(segment(2),segment(2),f.worker());
  void second.catch(()=>{});
  await pause(100);
  assert.equal((await f.journal()).length,1);
  await f.put(segment(1));
  await second;
  await f.drain();
  const media=await f.journal();
  assert.deepEqual(media.map(r=>r.path),["init.m4s",segment(1),segment(2)]);
  assert.ok(media[1]!.sequence<media[2]!.sequence);
  await f.put(segment(2));
  await assert.rejects(f.put(segment(2),"changed"),errorCode("live_media_conflict"));
  await assert.rejects(f.put(segment(7)),errorCode("live_media_order"));
  await assert.rejects(f.play(3),errorCode("live_media_order"));
  await assert.rejects(f.play(1,true),errorCode("live_media_order"));
  await f.drain();
  assert.deepEqual(await f.journal(),media);
  assert.equal(f.bee.started.length,3);
  await checkVersion(f,media[2]!,segment(2));
  const race=await Promise.allSettled(["left","right"].map(body=>f.put(segment(3),body,f.worker())));
  assert.equal(race.filter(r=>r.status==="fulfilled").length,1);
  assert.ok(race.some(r=>r.status==="rejected" && errorCode("live_media_conflict")(r.reason)));
  await f.drain();
  const winner=race[0]!.status==="fulfilled"?"left":"right";
  const rows=(await f.journal()).filter(r=>r.path===segment(3));
  assert.equal(rows.length,1);
  await checkVersion(f,rows[0]!,winner);
  assert.deepEqual(await f.worker().readMedia(f.view,segment(3)),bytes(winner));
  assert.equal(f.bee.started.length,4);
});

test("paid immutable retry: one failed Bee file POST retries the same version and stamp",async t=>{
  const f=await start(t);
  let failures=0;
  f.bee.control.beforeFile=async key=>{
    if(key===digest(1) && !failures){failures++;throw new Error("fixture_transient_file");}
  };
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  assert.equal(failures,1);
  assert.equal(f.bee.started.filter(key=>key===digest(1)).length,2);
  assert.equal(f.bee.ack.filter(key=>key===digest(1)).length,1);
  assert.deepEqual(f.bee.history,[render(manifest(1))]);
  assert.equal((await f.journal()).filter(r=>r.path===segment(1)).length,1);
  await f.play(1);
  await f.drain();
  assert.equal((await snapshots(f)).length,1);
  assert.equal(f.bee.feeds.length,1);
});

async function crossing(t:TestContext) {
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.put(segment(2)); // raced ahead of the older playlist
  await f.play(1);
  await f.put(segment(3)); // arrived afterwards, no playlist through 2 or 3
  await f.drain();
  assert.equal((await f.state()).admission,"live");
  assert.deepEqual(f.bee.history,[render(manifest(1))]);
  return f;
}

for (const failure of ["capture error","upload before the page closed","page closed"] as const) {
  test("paid failed start: storage starts again after "+failure,async t=>{
    const f=await start(t);
    if(failure!=="capture error") {
      await f.put("init.m4s");
      await f.drain();
    }
    if(failure==="page closed") {
      // Still preparing. The page is gone and no recovery has run yet.
      await assert.rejects(f.go(crypto.randomUUID()),errorCode("live_capture_changed"));
      await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) "+
        "WHERE community_id=? AND broadcast_id=?").bind(Date.now()-41_000,...f.scope).run();
    } else assert.equal((await f.route("/end","{}",f.worker(),f.capture)).broadcast?.state,"ended");
    const captures=[crypto.randomUUID(),crypto.randomUUID()];
    const results=await Promise.allSettled(captures.map(id=>f.go(id)));
    const won=results.filter(r=>r.status==="fulfilled");
    assert.equal(won.length,1,"exactly one new start may use the storage");
    const response=won[0]!.value!;
    assert.equal(response.status,201);
    const {broadcast}=await response.json() as {broadcast:LiveBroadcastView};
    assert.notEqual(broadcast.id,f.view.id);
    const rows=(await f.db.prepare("SELECT broadcast_id AS id,admission_state AS state,"+
      "json_type(broadcast_json,'$.paidAdmission') AS paid FROM live_broadcasts ORDER BY created_at_ms,broadcast_id")
      .all<{id:string;state:string;paid:string|null}>()).results;
    assert.equal(rows.length,2);
    assert.deepEqual({...rows.find(row=>row.id===f.view.id)},{id:f.view.id,state:"unpublished",paid:null});
    assert.deepEqual({...rows.find(row=>row.id===broadcast.id)},{id:broadcast.id,state:"preparing",paid:"object"});
    // The first page can no longer add to the storage.
    const posts=f.bee.started.length;
    await assert.rejects(f.put(segment(1)),errorCode("live_purchase_required"));
    assert.equal(f.bee.started.length,posts);
  });
}

test("paid interruption: one Resume revision wins, old capture fenced, joined tail is immutable",async t=>{
  const f=await crossing(t);
  const prior=(await snapshots(f))[0]!;
  const {revision}=await f.interrupt(11_000);
  const candidates=[crypto.randomUUID(),crypto.randomUUID()];
  const resume=(id:string)=>f.route("/resume",JSON.stringify({revision}),f.worker(),id);
  const results=await Promise.allSettled(candidates.map(resume));
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.ok(results.some(r=>r.status==="rejected" && errorCode("live_capture_changed")(r.reason)));
  const {current,revision:next}=await f.state();
  assert.equal(next,revision+1);
  const epoch=current.hostCapture;
  assert.equal(epoch.id,candidates[results.findIndex(r=>r.status==="fulfilled")]);
  assert.equal(epoch.continuation?.source,prior.sequence);
  assert.equal(epoch.continuation?.offset,3);
  await resume(epoch.id); // response-loss retry of the winner
  assert.equal((await f.state()).revision,next);
  await assert.rejects(f.put(segment(1)),errorCode("live_capture_changed"));
  const port=f.worker();
  await f.put("init.m4s","next-init",port,epoch);
  await f.put(segment(1),"next-segment",port,epoch);
  await f.put("live.m3u8",manifest(1,true),port,epoch);
  await f.drain();
  const expected=render(manifest(3))+'#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="'+uri("next-init")+
    '"\n#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:'+time(1)+"\n"+uri("next-segment")+"\n#EXT-X-ENDLIST\n";
  await replay(f,expected,epoch.id);
  assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
  await checkVersion(f,prior,manifest(1));
  const media=(await f.journal()).filter(r=>r.kind==="media");
  assert.deepEqual(media.map(r=>r.path),["init.m4s",segment(1),segment(2),segment(3),"init-r"+revision+".m4s",segment(4)]);
  await checkVersion(f,media.at(-1)!,"next-segment");
});

for (const left of ["playlist without its feed write","segment still uploading","segment out of attempts"] as const) {
  test("paid interruption: Resume finishes a "+left+" from the page that went away",async t=>{
    // Still recording: a closed playlist has no more segments to add, so it cannot resume.
    const {f,commits,source}=await lostHandoff(t,manifest(2));
    commits();
    await f.db.prepare("UPDATE live_swarm_publication_events SET error='swarm_paid_soc_unsent' "+
      "WHERE community_id=? AND broadcast_id=? AND status='uploading' AND kind='playlist'").bind(...f.scope).run();
    if(left!=="playlist without its feed write") {
      await f.drain();
      await f.put(segment(3));
      await f.drain();
      await f.db.prepare("UPDATE live_swarm_publication_events SET status=?,attempts=3,reference=NULL "+
        "WHERE community_id=? AND broadcast_id=? AND path=?")
        .bind(left==="segment still uploading"?"uploading":"failed",...f.scope,segment(3)).run();
    }
    const {revision}=await f.interrupt(11_000);
    const epoch=crypto.randomUUID();
    await f.route("/resume",JSON.stringify({revision}),f.worker(),epoch);
    const {current}=await f.state();
    assert.equal(current.hostCapture.id,epoch);
    assert.equal(current.hostCapture.continuation?.offset,left==="playlist without its feed write"?2:3);
    assert.deepEqual(f.bee.history,[render(manifest(1)),render(source)]);
    assert.ok((await f.journal()).every(row=>row.status==="confirmed"));
  });
}

// Ways a reload in the middle of a queue can fail to lead back into the Live: a
// piece or a pulse of the page before arrives while Resume checks; its cut-off
// request still holds the lease; the feed answers with an older playlist, and
// the first read of the newest one fails.
for (const late of ["a piece that arrives meanwhile","a pulse that arrives meanwhile","a lease left behind","a feed that lags behind"] as const) {
  test("paid interruption: Resume leads back into the live despite "+late,async t=>{
    const held=latch(),reached=latch();
    const f=await start(t,async key=>{
      if(late==="a piece that arrives meanwhile" && key.endsWith("/"+segment(4))) { reached.release(); await held.promise; }
    });
    t.after(()=>held.release());
    await f.put("init.m4s");
    for(let n=1;n<=3;n++) await f.put(segment(n));
    await f.play(1);
    await f.drain();
    await f.play(2);
    await f.drain();
    assert.equal(f.bee.feeds.length,2);
    let queued:Promise<void>|undefined;
    if(late==="a piece that arrives meanwhile") {
      queued=f.put(segment(4));
      await reached.promise;
      // Between the check of the journal and the last write.
      f.bee.control.beforeChunk=async()=>{ held.release(); await queued; };
      f.bee.control.beforeFeed=async()=>{ held.release(); await queued; };
    } else if(late==="a pulse that arrives meanwhile") {
      let sent:Promise<unknown>|undefined;
      f.bee.control.beforeChunk=f.bee.control.beforeFeed=async()=>{
        await (sent??=f.route("/heartbeat",'{"failed":false}',f.worker(),f.capture));
      };
    } else if(late==="a lease left behind") {
      await f.db.prepare("UPDATE live_swarm_publications SET lease_owner='cut-off request',lease_expires_at_ms=? "+
        "WHERE community_id=? AND broadcast_id=?").bind(Date.now()+4_000,...f.scope).run();
    } else {
      f.bee.control.beforeFeed=async()=>new Response(f.bee.feeds[0]!.slice(),{headers:{
        "content-type":"application/octet-stream","swarm-feed-index":index(0),"swarm-feed-index-next":index(1)}});
      let failed=false;
      f.bee.control.beforeChunk=async()=>{ if(!failed) { failed=true; return new Response(null,{status:503}); } };
    }
    const {revision}=await f.interrupt(11_000);
    const epoch=crypto.randomUUID();
    await f.route("/resume",JSON.stringify({revision}),f.worker(),epoch);
    await queued;
    f.bee.control.beforeFeed=async()=>{};
    f.bee.control.beforeChunk=async()=>{};
    const {current}=await f.state(),pieces=queued?4:3;
    assert.equal(current.hostCapture.id,epoch);
    assert.equal(current.hostCapture.continuation?.offset,pieces);
    // The page that went away can add nothing more, and the new one goes on after it.
    await assert.rejects(f.put(segment(pieces+1)),errorCode("live_capture_changed"));
    const port=f.worker();
    await f.put("init.m4s","next-init",port,{id:epoch});
    await f.put(segment(1),"next-segment",port,{id:epoch});
    await f.put("live.m3u8",manifest(1,true),port,{id:epoch});
    await f.drain();
    const ended=await f.route("/end","{}",f.worker(),epoch);
    assert.equal(ended.broadcast?.state,"ended");
    const replayed=new TextDecoder().decode((await f.worker().readPlaylist(f.view))!);
    assert.equal(replayed.match(/#EXTINF/g)?.length,pieces+1);
  });
}

// Two more ways: a playlist failed before it had a feed slot, so nothing sends it
// again; and the lease outlasts the time in which Resume could still publish, so
// the rest of that request would only use up the grace period.
const leaseFor = (f:Fixture,ms:number) => f.db.prepare(
  "UPDATE live_swarm_publications SET lease_owner=?,lease_expires_at_ms=? WHERE community_id=? AND broadcast_id=?")
  .bind(ms ? "cut-off request" : null,ms ? Date.now()+ms : 0,...f.scope).run();
for (const which of ["older","newest"] as const) {
  test("paid interruption: Resume settles the "+which+" playlist that failed before it had a slot",async t=>{
    const f=await start(t);
    await f.put("init.m4s");
    for(let n=1;n<=2;n++) await f.put(segment(n));
    if(which==="newest") await f.play(1);
    await f.drain();
    await leaseFor(f,60_000);
    await f.play(which==="newest" ? 2 : 1);
    const {sequence}=(await snapshots(f)).at(-1)!;
    const failed=await f.db.prepare("UPDATE live_swarm_publication_events SET status='failed',attempts=3 "+
      "WHERE community_id=? AND broadcast_id=? AND sequence=? AND status='pending' AND feed_index IS NULL").bind(...f.scope,sequence).run();
    assert.equal(failed.meta.changes,1);
    await leaseFor(f,0);
    if(which==="older") await f.play(2);
    await f.drain();
    const status=async()=>(await snapshots(f)).find(row=>row.sequence===sequence)?.status;
    assert.equal(await status(),"failed");
    assert.equal(f.bee.feeds.length,1);
    const {revision}=await f.interrupt(11_000),epoch=crypto.randomUUID();
    await f.route("/resume",JSON.stringify({revision}),f.worker(),epoch);
    assert.equal((await f.state()).current.hostCapture.id,epoch);
    assert.equal(await status(),which==="newest" ? "confirmed" : "skipped");
    assert.equal(f.bee.feeds.length,which==="newest" ? 2 : 1);
  });
}

for (const newer of ["confirmed","pending"] as const) {
  test("paid interruption: an older failed playlist is settled at once behind a "+newer+" one, whoever has the lease",async t=>{
    const f=await start(t);
    await f.put("init.m4s");
    for(let n=1;n<=3;n++) await f.put(segment(n));
    // Only a confirmed playlist puts it on air. Before that there is nothing to resume.
    await f.play(1);
    await f.drain();
    assert.equal((await f.state()).admission,"live");
    await leaseFor(f,60_000);
    await f.play(2);
    await f.db.prepare("UPDATE live_swarm_publication_events SET status='failed',attempts=3 "+
      "WHERE community_id=? AND broadcast_id=? AND kind='playlist' AND status='pending'").bind(...f.scope).run();
    if(newer==="confirmed") {
      await leaseFor(f,0);
      await f.play(3);
      await f.drain();
      await leaseFor(f,60_000);
    } else await f.play(3);
    const status=async()=>(await snapshots(f)).map(row=>row.status),sent=f.bee.feeds.length;
    assert.deepEqual(await status(),["confirmed","failed",newer]);
    const {revision}=await f.interrupt(11_000);
    await assert.rejects(f.route("/resume",JSON.stringify({revision}),f.worker(),crypto.randomUUID()),errorCode("live_resume_pending"));
    assert.deepEqual(await status(),["confirmed","skipped",newer]);
    assert.equal(f.bee.feeds.length,sent);
  });
}

test("paid interruption: a recovery turn that began before a newer playlist never sends the older one after it",async t=>{
  const claiming=latch(),claim=latch();
  let holdClaim=false,reopened:(()=>Promise<void>)|undefined;
  const f=await start(t,undefined,db=>new Proxy(db,{get(target,name){
    if(name!=="prepare") {
      const value=Reflect.get(target,name);
      return typeof value==="function" ? value.bind(target) : value;
    }
    return (sql:string)=>{
      const statement=target.prepare(sql),recovery=holdClaim && /SET lease_owner=\?/.test(sql),
        resume=!!reopened && /UPDATE live_swarm_publication_events .*kind='media' OR/s.test(sql);
      if(!recovery && !resume) return statement;
      return {bind:(...args:unknown[])=>({run:async()=>{
        if(recovery) { holdClaim=false; claiming.release(); await claim.promise; }
        const result=await statement.bind(...args).run(),next=reopened;
        if(resume) { reopened=undefined; await next?.(); }
        return result;
      }})};
    };
  }}));
  t.after(()=>claim.release());
  await f.put("init.m4s");
  for(let n=1;n<=2;n++) await f.put(segment(n));
  await f.drain();
  await leaseFor(f,60_000);
  await f.play(1);
  const older=(await snapshots(f)).at(-1)!.sequence,status=async()=>(await snapshots(f)).map(row=>row.status);
  // It reads which file is the newest, and then waits for the lease.
  holdClaim=true;
  const recovering=f.recoverScheduled();
  await claiming.promise;
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='failed',attempts=3 "+
    "WHERE community_id=? AND broadcast_id=? AND sequence=?").bind(...f.scope,older).run();
  await leaseFor(f,0);
  await f.play(2);
  await f.drain();
  assert.deepEqual(await status(),["failed","confirmed"]);
  const {revision}=await f.interrupt(11_000),epoch=crypto.randomUUID();
  let turned=false;
  // The recovery gets the lease before Resume does.
  reopened=async()=>{ claim.release(); await recovering; turned=true; };
  await f.route("/resume",JSON.stringify({revision}),f.worker(),epoch);
  assert.ok(turned);
  assert.deepEqual(f.bee.history,[render(manifest(2))]);
  assert.deepEqual(await status(),["skipped","confirmed"]);
  const {current}=await f.state();
  assert.equal(current.hostCapture.id,epoch);
  assert.equal(current.hostCapture.continuation?.offset,2);
});

test("paid interruption: Resume settles a playlist whose file the storage refused for a second",async t=>{
  const f=await start(t),pieces=31,media=new Set(["init.m4s",...Array.from({length:pieces},(_,i)=>segment(i+1))].map(name=>sha(bytes(name))));
  await f.put("init.m4s");
  for(let n=1;n<=pieces;n++) await f.put(segment(n));
  await f.play(1);
  await f.drain();
  // Only a playlist too long for a feed slot is a file, and it is stored before it has a slot.
  // Its three attempts take about a second. Count them, so that a slow machine tests the same.
  let attempts=0;
  f.bee.control.beforeFile=async reference=>{
    if(media.has(reference)) return;
    if(++attempts<=3) throw new Error("fixture storage refuses");
  };
  await f.play(pieces);
  await f.drain();
  const last=async()=>(await snapshots(f)).at(-1)!;
  assert.equal((await last()).status,"failed");
  assert.equal(attempts,3);
  assert.equal(f.bee.feeds.length,1);
  const {revision}=await f.interrupt(11_000),epoch=crypto.randomUUID();
  await f.route("/resume",JSON.stringify({revision}),f.worker(),epoch);
  const {current}=await f.state();
  assert.equal(current.hostCapture.id,epoch);
  assert.equal(current.hostCapture.continuation?.offset,pieces);
  assert.equal((await last()).status,"confirmed");
  assert.equal(f.bee.feeds.length,2);
  assert.equal(f.bee.history.at(-1),render(manifest(pieces)));
});

test("paid interruption: Resume that can publish nothing more answers at once, and the next one succeeds",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  for(let n=1;n<=2;n++) await f.put(segment(n));
  await f.play(1);
  await f.drain();
  await leaseFor(f,12_000);
  await f.play(2);
  const {revision}=await f.interrupt(11_000),epoch=crypto.randomUUID(),body=JSON.stringify({revision});
  const asked=performance.now();
  await assert.rejects(f.route("/resume",body,f.worker(),epoch),errorCode("live_resume_pending"));
  const waited=performance.now()-asked;
  assert.ok(waited>8_000 && waited<14_000,Math.round(waited)+" ms");
  // As the page does it.
  await pause(1_000);
  await f.route("/resume",body,f.worker(),epoch);
  assert.equal((await f.state()).current.hostCapture.id,epoch);
  assert.equal((await snapshots(f)).at(-1)?.status,"confirmed");
});

test("paid grace expiry: cold recovery appends both sides of a lagging snapshot once",async t=>{
  const f=await crossing(t);
  await f.interrupt(41_000);
  await f.worker().recover();
  const {current,admission}=await f.state();
  assert.equal(admission,"ended");
  assert.equal(current.endReason,"grace_expired");
  assert.equal(current.replayPending,undefined);
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(manifest(3,true))]);
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(3,true))));
  const rows=await snapshots(f);
  assert.equal(rows.length,2);
  await checkVersion(f,rows[1]!,manifest(3,true));
  await f.worker().recover();
  assert.deepEqual(await snapshots(f),rows);
  assert.equal(f.bee.feeds.length,2);
  assert.equal(f.bee.started.length,4);
});

// The second Live on f4: the host's computer stood still, and piece 269 became 5.8 s long under a
// target of 2 s. After a Resume the server refused the playlist with it, and every later one.
const stalled=[1.979200124741,5.820800065994,1.174499988556];
const lines=(durations:number[],name:(n:number)=>string)=>durations.map((duration,i)=>
  "#EXTINF:"+duration+",\n#EXT-X-PROGRAM-DATE-TIME:"+time(i+1)+"\n"+name(i+1)+"\n").join("");
const pageHeader='#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n';
async function withStalledPiece(t:TestContext,resumed:boolean) {
  const f=await start(t);
  let epoch=f.capture;
  if(resumed) {
    await f.put("init.m4s");
    for(let n=1;n<=2;n++) await f.put(segment(n));
    await f.play(2);
    await f.drain();
    const {revision}=await f.interrupt(11_000);
    epoch=crypto.randomUUID();
    await f.route("/resume",JSON.stringify({revision}),f.worker(),epoch);
  }
  const port=f.worker(),name=(n:number)=>"page-"+segment(n);
  await f.put("init.m4s","page-init",port,{id:epoch});
  const piece=(n:number,duration:number)=>f.route("/file/"+segment(n),name(n),port,epoch,{
    "x-live-capture-completed-at-ms":String(Date.now()),"x-live-segment-timing":duration+","+time(n)});
  const play=(durations:number[],end=false)=>f.put("live.m3u8",
    pageHeader+lines(durations,segment)+(end?"#EXT-X-ENDLIST\n":""),port,{id:epoch});
  const recorded=(durations:number[],target:number)=>(resumed
    ? render(manifest(2))+'#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="'+uri("page-init")+'"\n'
    : pageHeader.replace("init.m4s",uri("page-init"))).replace("TARGETDURATION:2","TARGETDURATION:"+target)+
    lines(durations,n=>uri(name(n)));
  return {f,epoch,piece,play,recorded};
}
for (const resumed of [true,false]) {
  const when=resumed?"after a Resume":"without a Resume";
  test("paid long piece: the live goes on "+when+", and its replay has everything",async t=>{
    const {f,epoch,piece,play,recorded}=await withStalledPiece(t,resumed);
    const all=[...stalled,...Array<number>(10).fill(2)];
    for(let n=1;n<=all.length;n++) {
      await piece(n,all[n-1]!);
      await play(all.slice(0,n));
    }
    await f.drain();
    // Viewers get a target that covers the longest piece.
    assert.equal(f.bee.history.at(-1),recorded(all,6));
    await play(all,true);
    await f.drain();
    await replay(f,recorded(all,6)+"#EXT-X-ENDLIST\n",epoch);
  });

  test("paid long piece: a length that no piece can have is refused "+when+", and the live goes on",async t=>{
    const {f,epoch,piece,play,recorded}=await withStalledPiece(t,resumed);
    await piece(1,60);
    for(const length of ["9".repeat(22),"9".repeat(310),"60.1","0","1.2.3","1e1",""])
      await assert.rejects(f.put("live.m3u8",pageHeader+lines([2],segment).replace("#EXTINF:2,","#EXTINF:"+length+","),
        f.worker(),{id:epoch}),errorCode("invalid_live_media"),length.slice(0,30));
    await play([60]);
    await f.drain();
    assert.equal(f.bee.history.at(-1),recorded([60],60));
  });

  test("paid long piece: a host who vanished "+when+" leaves a replay with everything that was stored",async t=>{
    const {f,piece,play,recorded}=await withStalledPiece(t,resumed);
    // As on f4: the last playlist that was taken ends before the pieces that follow it.
    await piece(1,2);
    await play([2]);
    await f.drain();
    for(const [i,duration] of stalled.entries()) await piece(i+2,duration);
    await f.drain();
    await f.interrupt(41_000);
    await f.worker().recover();
    assert.equal((await f.state()).current.replayPending,undefined,"the replay was never closed");
    const closed=recorded([2,...stalled],6)+"#EXT-X-ENDLIST\n";
    assert.equal(f.bee.history.at(-1),closed);
    assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(closed));
    assert.deepEqual(f.bee.history.slice(0,-1).at(-1),recorded([2],2),"a target that fits stays");
  });

  test("paid long piece: a page that reloads right behind it "+when+" can resume",async t=>{
    const {f,piece,play,recorded}=await withStalledPiece(t,resumed);
    await piece(1,2);
    await play([2]);
    await f.drain();
    for(const [i,duration] of stalled.entries()) await piece(i+2,duration);
    const {revision}=await f.interrupt(11_000);
    const next=crypto.randomUUID(),port=f.worker();
    await f.route("/resume",JSON.stringify({revision}),port,next);
    await f.put("init.m4s","next-init",port,{id:next});
    await f.put(segment(1),"next-segment",port,{id:next});
    await f.put("live.m3u8",manifest(1,true),port,{id:next});
    await f.drain();
    await replay(f,recorded([2,...stalled],6)+'#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="'+uri("next-init")+
      '"\n#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:'+time(1)+"\n"+uri("next-segment")+"\n#EXT-X-ENDLIST\n",next);
  });
}

test("paid interruption: a missing timing on a crossed segment never fabricates replay",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.route("/file/"+segment(2),segment(2),f.transport,f.capture);
  await f.play(1);
  await f.drain();
  const {revision}=await f.interrupt(11_000);
  await assert.rejects(f.route("/resume",JSON.stringify({revision}),f.worker(),crypto.randomUUID()),
    errorCode("live_resume_unavailable"));
  await f.interrupt(41_000);
  await f.worker().recover();
  assert.equal((await f.state()).current.replayPending,true);
  assert.deepEqual(f.bee.history,[render(manifest(1))]);
});

// A selected private writer could silently use ordinary fetch for the issuer,
// a Bee SDK operation or a direct read. A replaced binding must not inherit
// queued work. A lost SOC acknowledgement must not cause a second POST.
async function privateCaller(f:Fixture) {
  const { PrivateKey } = await import("@ethersphere/bee-js");
  const scope={origin:"https://community.invalid",communityId:f.view.communityId,
    installationId:word("installation"),generation:"writer-1"};
  const calls:string[]=[], outside:string[]=[];
  const binding={...scope,nodeUrl:origin,paidOwner:owner,hostWallet,
    feedOwner:new PrivateKey(f.config.feedPrivateKey).publicKey().address().toHex(),
    async fetch(request:Request) {
      const url=new URL(request.url);
      assert.equal(url.origin,origin);
      assert.equal(request.redirect,"manual");
      for(const header of ["origin","cookie","x-csrf-token","x-live-capture"])
        assert.equal(request.headers.has(header),false);
      calls.push(request.method+" "+url.pathname);
      if(url.pathname==="/pirate-writer/bindings-check" || request.method==="GET" &&
          !/^\/(feeds|chunks|bzz)\//.test(url.pathname)) return new Response(null,{status:503});
      return f.bee.send(request);
    }};
  const site={current:binding as typeof binding|undefined};
  const selection={...scope,current:()=>site.current};
  Object.assign(f.env,{LIVE_PRIVATE_WRITER:selection});
  const open=()=>f.installed(false,async url=>{
    outside.push(new URL(url).origin);
    return new Response(null,{status:503});
  });
  return {site,binding,selection,calls,outside,open};
}

test("private Live checks writer health and durable bindings separately from both chain readers",async t=>{
  const f=await start(t), p=await privateCaller(f);
  await assert.rejects(p.open().quote(),errorCode("live_disk_unknown"));
  assert.deepEqual(p.calls.sort(),["GET /addresses","GET /chainstate","GET /health","GET /peers",
    "GET /readiness","POST /pirate-writer/bindings-check"]);
  assert.deepEqual([...new Set(p.outside)].sort(),["https://rpc-a.invalid","https://rpc-b.invalid"]);
});

test("private Live rejects absent, mismatched, replaced and external writers before publication",async t=>{
  const f=await start(t), p=await privateCaller(f);
  const {writer}=p.open();
  await assert.rejects(f.go(f.capture,f.transport),errorCode("live_purchase_required"));
  for(const change of [{generation:"writer-2"},{installationId:word("other")},{communityId:word("other")},
    {origin:"https://other.invalid"},{nodeUrl:"https://other.invalid"},{paidOwner:payer},
    {hostWallet:payer},{feedOwner:"0".repeat(40)}]) {
    p.site.current={...p.binding,...change};
    assert.throws(p.open,errorCode("live_paid_writer_invalid"));
  }
  p.site.current=undefined;
  assert.throws(p.open,errorCode("live_paid_writer_invalid"));
  await assert.rejects(f.go(f.capture,writer),errorCode("live_purchase_required"));
  p.site.current={...p.binding};
  await assert.rejects(f.put("init.m4s","init.m4s",writer),errorCode("live_purchase_required"));
  p.site.current=p.binding;
  const {swarmConfiguration}=await import("../services/community-live-swarm.ts");
  const {LIVE_PAID_OWNER:_,...fixed}=f.env;
  assert.equal(swarmConfiguration({...fixed,LIVE_SWARM_POSTAGE_BATCH_ID:batch.slice(2)}),null);
  p.selection.installationId=word("other");
  p.site.current.installationId=p.selection.installationId;
  assert.throws(p.open,errorCode("live_paid_writer_invalid"));
  assert.deepEqual(p.calls,[]);
  assert.equal(f.bee.control.external,0);
  assert.equal((await f.journal()).length,0);
});

test("private Live publishes once through Bee and reads verified pointers and media under the stored gateway",async t=>{
  const f=await start(t), p=await privateCaller(f);
  const gateway="https://playback.invalid";
  f.env.LIVE_SWARM_GATEWAY_URL=gateway;
  const open=p.open();
  assert.equal((await f.go(f.capture,open.writer))?.status,200);
  await assert.rejects(f.viewer("live.m3u8",open.writer),errorCode("live_broadcast_not_found"));
  assert.equal(p.calls.length,0);
  const upload=async(path:string,body=path)=>{
    const {writer,jobs}=p.open();
    await f.put(path,body,writer);
    await Promise.all(jobs);
  };
  await upload("init.m4s");
  await upload(segment(1));
  const source=manifest(1).replace("#EXTINF","#"+"p".repeat(3900)+"\n#EXTINF");
  const expected=render(source).replaceAll(origin,gateway);
  f.bee.control.soc=async(_signal,commit)=>{await commit();throw new TypeError("fixture lost reply");};
  await upload("live.m3u8",source);
  const {writer}=p.open();
  await writer.drain(f.view);
  assert.equal((await f.state()).admission,"live");
  assert.deepEqual(f.bee.history,[expected]);
  assert.equal(await (await f.viewer("live.m3u8",writer))?.text(),source);
  assert.equal(await (await f.viewer(segment(1),writer))?.text(),segment(1));
  const journal=await writer.journal!(f.view);
  assert.equal(journal.gatewayUrl,gateway);
  assert.equal(journal.events.at(-1)?.feedIndex,index(0));
  assert.equal(journal.events.at(-1)?.status,"confirmed");
  assert.deepEqual({...await leaseState(f)},{owner:null,expires:0});
  assert.equal(p.calls.filter(c=>c==="POST /bzz").length,3);
  assert.equal(p.calls.filter(c=>c.startsWith("POST /soc/")).length,1);
  assert.ok(p.calls.includes("GET /feeds/"+journal.feedOwner+"/"+journal.feedTopic));
  assert.ok(p.calls.some(c=>c.startsWith("GET /chunks/")));
  assert.ok(p.calls.includes("GET /bzz/"+sha(bytes(expected))+"/"));
  assert.ok(p.calls.includes("GET /bzz/"+digest(1)+"/"));
  assert.equal(f.bee.control.external,0);
  assert.deepEqual(p.outside,[]);
});

test("private Live retries an explicit refusal but keeps a redirected POST outstanding until readback",async t=>{
  const f=await start(t), p=await privateCaller(f);
  for(const path of ["init.m4s",segment(1)]) {
    const {writer,jobs}=p.open();
    await f.put(path,path,writer);
    await Promise.all(jobs);
  }
  let sent=0;
  f.bee.control.soc=async(_signal,commit)=>{
    if(++sent===1) return new Response(null,{status:503});
    await commit();
    f.bee.control.hideChunks=true;
    return Response.redirect("https://other.invalid",307);
  };
  const request=p.open();
  await f.put("live.m3u8",manifest(1),request.writer);
  await Promise.all(request.jobs);
  assert.equal(sent,2);
  assert.equal(f.bee.wire[0],f.bee.wire[1]);
  const pending=(await snapshots(f)).at(-1)!;
  assert.equal(pending.status,"uploading");
  assert.equal(pending.feedIndex,index(0));
  assert.equal(pending.attempts,2);
  assert.equal((await f.state()).admission,"preparing");
  f.bee.control.hideChunks=false;
  await p.open().writer.drain(f.view);
  assert.equal((await snapshots(f)).at(-1)?.status,"confirmed");
  assert.equal(sent,2);
  assert.equal(f.bee.control.external,0);
});

// The private path reads each response independently. Hold the actual Bee
// reads open while the public decision changes, including for bodyless HEAD.
for(const [change,code,status] of [
  ["visible",null,200],["expired","live_replay_expired",410],
  ["unpublished","live_broadcast_not_found",404],["replaced","live_broadcast_not_found",404],
  ["pending","live_replay_pending",503],
] as const) {
  test("private Live delayed playlist and media GET and HEAD when replay is "+change,async t=>{
    const f=await start(t);
    await f.put("init.m4s");
    await f.put(segment(1));
    await f.play(1);
    await f.drain();
    await f.play(1,true);
    await f.drain();
    const expected=render(manifest(1,true));
    await replay(f,expected);
    const {current}=await f.state();
    const p=await privateCaller(f), hold=f.gate();
    Object.assign(f.env,{LIVE_WAIT_UNTIL:(job:Promise<unknown>)=>{void job.catch(()=>{});}});
    let now=current.replayUntilMs-1, reads=0;
    f.bee.control.beforeChunk=f.bee.control.beforeObject=async()=>{reads++;await hold.promise;};
    const waiting=Promise.allSettled(["live.m3u8",segment(1)].flatMap(path=>
      ["GET","HEAD"].map(method=>f.viewer(path,p.open().writer,method,()=>now))));
    try {
      await until(()=>reads===4);
      if(change==="expired") now=current.replayUntilMs;
      if(change==="unpublished" || change==="replaced" || change==="pending") {
        const row={...current,...(change==="replaced"?{id:crypto.randomUUID()}:{}),
          ...(change==="pending"?{replayPending:true}:{})};
        await f.db.prepare("UPDATE live_broadcasts SET broadcast_id=?,broadcast_json=?,admission_state=? "+
          "WHERE community_id=? AND broadcast_id=?")
          .bind(row.id,JSON.stringify(row),change==="unpublished"?"unpublished":"ended",...f.scope).run();
      }
    } finally { hold.release(); }
    const results=await waiting;
    if(code) {
      assert.deepEqual(results.map(r=>r.status==="rejected"?[r.reason.status,r.reason.code]:r.value?.status),
        Array(4).fill([status,code]));
    } else {
      const bodies=[];
      for(const result of results) {
        assert.equal(result.status,"fulfilled");
        assert.equal(result.value?.status,status);
        bodies.push(await result.value?.text());
      }
      assert.deepEqual(bodies,[manifest(1,true),"",segment(1),""]);
    }
  });
}

test("paid pointer: immutable playlist POST before SOC, exact pointer and corrupted gateway refusal",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  const source=manifest(1,true).replace("#EXT-X-ENDLIST","#"+"x".repeat(3900)+"\n#EXT-X-ENDLIST");
  const expected=render(source),reference=sha(bytes(expected)),hold=f.gate();
  f.bee.control.beforeFile=async key=>{if(key===reference)await hold.promise;};
  await f.put("live.m3u8",source);
  await until(()=>f.bee.started.includes(reference));
  assert.equal(f.bee.feeds.length,1);
  assert.equal((await snapshots(f)).at(-1)!.feedIndex,undefined);
  hold.release();
  await f.drain();
  assert.equal(f.bee.started.length,3);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(f.bee.feeds[1]!)),
    {schema:"pirate.live-playlist-reference/1",reference});
  await replay(f,expected);
  f.bee.files.set(reference,bytes(render(manifest(1))));
  await assert.rejects(f.worker().readPlaylist(f.view),errorCode("live_playlist_unavailable"));
});

// Keep the provider slow on *every* upload of this object. Speeding up a
// retry would hide a lost pointer receipt. No further PUT or drain rescues it.
for (const [delay, cold] of [[6250,false],[10500,true]] as const) {
  test("paid pointer: slow indirect file then SOC via "+(cold?"cold recovery":"one registered request"),async t=>{
    const f=await start(t);
    await f.put("init.m4s");
    await f.put(segment(1));
    await f.play(1);
    await f.drain();
    const source=manifest(1,true).replace("#EXT-X-ENDLIST","#"+"p".repeat(3900)+"\n#EXT-X-ENDLIST");
    const expected=render(source), reference=sha(bytes(expected));
    const pointer={schema:"pirate.live-playlist-reference/1",reference};
    const acked=()=>f.bee.ack.filter(key=>key===reference).length;
    let posts=0, early=false;
    f.bee.control.beforeFile=async key=>{if(key===reference)await pause(delay);};
    f.bee.control.soc=async (signal,commit)=>{
      posts++;
      if(!acked()) early=true;
      await pause(5488);
      signal.throwIfAborted();
      return commit();
    };
    const request=f.installed();
    await f.put("live.m3u8",source,request.writer);
    await Promise.all(request.jobs);
    request.writer.close();
    // Production runs the recovery transport without a request context.
    // Use a new writer after the only PUT's registered lifetime has ended.
    if(cold) await f.recoverScheduled();
    assert.equal(acked(),1,"the already accepted pointer file was uploaded again");
    assert.equal(f.bee.started.filter(key=>key===reference).length,1);
    assert.equal(early,false);
    assert.equal(posts,1,"the indirect update never reached the feed exactly once");
    assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(f.bee.feeds[1]!)),pointer);
    const latest=(await snapshots(f)).at(-1)!;
    assert.equal(latest.status,"confirmed");
    assert.equal(latest.reference,reference);
    assert.equal((await leaseState(f)).owner,null);
    await replay(f,expected);
    assert.equal(posts,1);
    assert.equal(acked(),1);
    t.diagnostic(JSON.stringify({delay,cold,posts,fileAcks:acked(),feedIndex:latest.feedIndex,
      pointerSha256:latest.payloadSha256,playlistSha256:reference}));
  });
}

test("paid authority: invalid CSRF, capture or private writer digest never causes a Bee POST",async t=>{
  const f=await start(t);
  await assert.rejects(f.route("/file/init.m4s","init",f.worker(),f.capture,{"x-csrf-token":"bad"}),
    errorCode("csrf_required"));
  await assert.rejects(f.route("/file/init.m4s","init",f.worker(),crypto.randomUUID()),
    errorCode("live_capture_changed"));
  await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.paidAdmission.writer.digest',?) "+
    "WHERE community_id=? AND broadcast_id=?").bind(word("wrong"),...f.scope).run();
  await assert.rejects(f.put("init.m4s"),errorCode("live_paid_writer_invalid"));
  await assert.rejects(f.worker().recover(),errorCode("live_paid_writer_invalid"));
  assert.equal(f.bee.started.length+f.bee.feeds.length,0);
  const count=await f.db.prepare("SELECT COUNT(*) AS n FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=?")
    .bind(...f.scope).first();
  assert.equal(count?.n,0);
});

test("paid snapshots: stale known retry ACKs only its own bytes, unseen revisions cannot roll back",async t=>{
  const f=await start(t);
  const at=Date.now()-1000;
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.put("live.m3u8",manifest(1),f.transport,{id:f.capture},at);
  await f.drain();
  await f.put(segment(2));
  await f.put("live.m3u8",manifest(2),f.worker(),{id:f.capture},at+1);
  await f.drain();
  const before=await snapshots(f);
  await f.put("live.m3u8",manifest(1),f.worker(),{id:f.capture},at);
  await assert.rejects(f.put("live.m3u8",manifest(1,true),f.worker(),{id:f.capture},at),errorCode("live_media_order"));
  await assert.rejects(f.play(1),errorCode("live_media_order"));
  await f.drain();
  assert.deepEqual(await snapshots(f),before);
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(manifest(2))]);
  await checkVersion(f,before[0]!,manifest(1));
  await checkVersion(f,before[1]!,manifest(2));
});

test("paid grace recovery: uncertain close is read at its saved index and never sent again",async t=>{
  const f=await crossing(t);
  await f.interrupt(41_000);
  f.bee.control.beforeFeedAck=async slot=>{
    if(slot===1){
      f.bee.control.hideChunks=true;
      throw new Error("fixture_uncertain_close");
    }
  };
  await f.worker().recover();
  assert.equal((await f.state()).current.replayPending,true);
  assert.equal(f.bee.feeds.length,2);
  const reads=f.bee.control.exactReads;
  await f.worker().recover();
  assert.ok(f.bee.control.exactReads>reads);
  assert.equal((await f.state()).current.replayPending,true);
  assert.equal(f.bee.feeds.length,2);
  f.bee.control.hideChunks=false;
  await f.worker().recover();
  assert.equal((await f.state()).current.replayPending,undefined);
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(manifest(3,true))]);
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(3,true))));
});

test("paid competing playlist revisions: two independent retries get one version and one feed slot",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.drain();
  const at=Date.now();
  const same=()=>f.put("live.m3u8",manifest(1),f.worker(),{id:f.capture},at);
  await Promise.all([same(),same()]);
  await f.drain();
  const initial=await snapshots(f);
  assert.equal(initial.length,1);
  await checkVersion(f,initial[0]!,manifest(1));
  assert.deepEqual(f.bee.history,[render(manifest(1))]);
  await f.put(segment(2));
  await f.put(segment(3));
  const race=await Promise.allSettled([2,3].map(n=>
    f.put("live.m3u8",manifest(n),f.worker(),{id:f.capture},at+1)));
  assert.ok(race.some(r=>r.status==="fulfilled"));
  for(const result of race) if(result.status==="rejected"){
    assert.ok(["live_media_conflict","live_media_order"].includes(result.reason?.code));
  }
  await f.drain();
  const rows=await snapshots(f);
  const accepted=[1,...[2,3].filter((_,i)=>race[i]!.status==="fulfilled")];
  assert.deepEqual(rows.map(r=>r.playlist?.highestContiguousMediaSegment),accepted);
  for(const [i,row] of rows.entries())await checkVersion(f,row,manifest(accepted[i]!));
  assert.deepEqual(f.bee.history,rows.filter(r=>r.status==="confirmed").map(r=>
    render(manifest(r.playlist!.highestContiguousMediaSegment))));
  assert.equal(f.bee.history.at(-1),render(manifest(accepted.at(-1)!)));
});


// Keep each PUT's installed writer and waitUntil separate. D1 and R2 remain
// the real fixture bindings. The probe delays only one bound release UPDATE.
function leaseMeter() {
  const m = { claims:0, renewals:0, releases:0, reads:0, delayed:false, failAck:false,
    finishes:0, beforeRelease: async () => {}, beforeFinish: async () => {} };
  function wrap(db:D1Database):D1Database {
    return new Proxy(db, {get(target, key) {
      if (key !== "prepare") {
        const value = Reflect.get(target,key,target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql:string) => {
        const statement=target.prepare(sql);
        if (/^\s*SELECT/i.test(sql) && sql.includes("live_swarm_publications")) m.reads++;
        const field = /SET lease_owner=NULL/.test(sql) ? "releases" :
          /SET lease_owner=\?/.test(sql) ? "claims" :
          /SET lease_expires_at_ms=\?/.test(sql) ? "renewals" :
          /SET status=\?, reference=COALESCE/.test(sql) ? "finishes" : null;
        if (!field) return statement;
        return { bind(...args:unknown[]) {
          const bound=statement.bind(...args);
          return { async run() {
            m[field]++;
            if(field==="releases") await m.beforeRelease();
            if(field==="finishes") await m.beforeFinish();
            const result=await bound.run();
            if(field==="claims" && m.failAck && result.meta.changes===1) {
              m.failAck=false;
              throw new Error("fixture lost claim acknowledgement");
            }
            return result;
          }};
        }};
      };
    }});
  }
  return {m,wrap};
}
// Lease, intake and dispatch budgets read Date.now, and each turn's requests end at an
// AbortSignal.timeout. Hold both so only the test can spend them, however slowly the
// machine runs. Polling sleeps and storage stay real.
function leaseClock(t:TestContext) {
  let at=Date.now(), ran=0;
  let due:{at:number;fire:()=>void}[]=[];
  const after=(ms:number)=>new Promise<void>(resolve=>{due.push({at:ran+ms,fire:resolve});});
  t.mock.method(Date,"now",()=>at);
  t.mock.method(AbortSignal,"timeout",(ms:number)=>{
    const controller=new AbortController();
    due.push({at:ran+ms,fire:()=>controller.abort(new DOMException("fixture timeout","TimeoutError"))});
    return controller.signal;
  });
  return {
    after,
    /** Move the budgets only. Requests already sent keep their time. */
    age(ms:number){at+=ms;},
    /** Let time pass for the budgets and for requests in flight. */
    run(ms:number){
      at+=ms;
      ran+=ms;
      const ready=due.filter(x=>x.at<=ran).sort((a,b)=>a.at-b.at);
      due=due.filter(x=>x.at>ran);
      for(const x of ready)x.fire();
    },
  };
}
async function leaseState(f:Fixture) {
  const row=await f.db.prepare("SELECT lease_owner AS owner,lease_expires_at_ms AS expires "+
    "FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?")
    .bind(...f.scope).first<{owner:string|null;expires:number}>();
  assert.ok(row);
  return row;
}

test("paid lease: last fresh PUT during release survives a missed poll without drain", {timeout:300_000}, async t=>{
  const {m,wrap}=leaseMeter(), f=await start(t,undefined,wrap), hold=f.gate(Infinity);
  leaseClock(t);
  m.beforeRelease=async()=>{m.delayed=true; await hold.promise;};
  const first=f.installed();
  await f.put("init.m4s","init.m4s",first.writer);
  await until(()=>m.delayed);
  const reads=m.reads;
  assert.equal(first.jobs.length,1);
  const second=f.installed();
  await f.put(segment(1),segment(1),second.writer);
  assert.equal(second.jobs.length,1);
  await pause(4000); // Exhausts the old 8 attempts, including the final sleep.
  assert.ok(m.reads-reads<24,"unexpected polling amplification");
  const attempts=m.claims;
  assert.equal(f.bee.started.includes(digest(1)),false);
  hold.release();
  await Promise.all([...first.jobs,...second.jobs]);
  assert.equal(f.bee.ack.filter(x=>x===digest(1)).length,1);
  assert.equal(attempts,1);
  assert.equal(m.claims,2);
  assert.equal(m.renewals,0);
  assert.deepEqual({...await leaseState(f)},{owner:null,expires:0});
});

test("paid lease: refused lifetime registration leaves no writer and exact retry resumes",async t=>{
  const {m,wrap}=leaseMeter(), f=await start(t,undefined,wrap);
  await assert.rejects(f.put("init.m4s","init.m4s",f.installed(true).writer),/fixture registration refused/);
  await pause(125);
  assert.equal(m.claims,0);
  assert.equal(f.bee.started.length,0);
  assert.equal((await leaseState(f)).owner,null);
  const retry=f.installed();
  await f.put("init.m4s","init.m4s",retry.writer);
  await Promise.all(retry.jobs);
  assert.equal(m.claims,1);
  assert.equal((await f.journal()).length,1);
  assert.equal(f.bee.ack.length,1);
});

test("paid lease: fresh PUTs share one capped writer while End waits for the last bytes",{timeout:300_000},async t=>{
  const {m,wrap}=leaseMeter(), f=await start(t,undefined,wrap), hold=f.gate(Infinity);
  leaseClock(t);
  const init=f.installed();
  await f.put("init.m4s","init.m4s",init.writer);
  await Promise.all(init.jobs);
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  assert.equal((await f.state()).admission,"live");
  const baseline=m.claims;
  f.bee.control.beforeFile=async key=>{if(key===digest(2))await hold.promise;};
  const a=f.installed(), b=f.installed(), c=f.installed();
  const at=Date.now();
  await f.put(segment(2),segment(2),a.writer);
  await until(()=>f.bee.started.includes(digest(2)));
  const first=await leaseState(f);
  assert.ok(first.owner && first.expires>at && first.expires-at<27_000);
  await f.put(segment(3),segment(3),b.writer);
  await f.put("live.m3u8",manifest(3,true),c.writer);
  await until(()=>f.bee.ack.includes(digest(3)));
  assert.deepEqual({...await leaseState(f)},{...first});
  assert.equal(m.claims-baseline,1);
  assert.equal(m.renewals,0);
  assert.ok(f.bee.control.peak>=2 && f.bee.control.peak<=8);
  const end=replay(f,render(manifest(3,true)));
  await pause(350);
  assert.equal((await f.state()).current.state==="ended",false);
  assert.equal(f.bee.feeds.length,1);
  hold.release();
  await end;
  await Promise.all([...a.jobs,...b.jobs,...c.jobs]);
  assert.equal(f.bee.feeds.length,2);
  assert.equal(f.bee.started.length,4);
  assert.equal((await leaseState(f)).owner,null);
});

test("paid lease: lost claim acknowledgement recovers the same commit once",async t=>{
  const {m,wrap}=leaseMeter(), f=await start(t,undefined,wrap);
  m.failAck=true;
  const a=f.installed();
  await f.put("init.m4s","init.m4s",a.writer);
  await Promise.all(a.jobs);
  assert.equal(m.failAck,false);
  assert.equal(f.bee.ack.length,1);
  assert.equal(m.claims,1);
  assert.equal((await leaseState(f)).owner,null);
  const b=f.installed();
  await f.put("init.m4s","init.m4s",b.writer);
  await Promise.all(b.jobs);
  assert.equal(m.claims,1);
  assert.equal(f.bee.started.length,1);
});

test("paid lease: takeover between the last read and D1 commit fences stale acknowledgement",{timeout:300_000},async t=>{
  const {m,wrap}=leaseMeter(), f=await start(t,undefined,wrap);
  leaseClock(t);
  const successor=crypto.randomUUID();
  m.beforeFinish=async()=>{
    await f.db.prepare("UPDATE live_swarm_publications SET lease_owner = ?, lease_expires_at_ms = ? "+
      "WHERE community_id=? AND broadcast_id=?").bind(successor,Date.now()+8000,...f.scope).run();
  };
  const a=f.installed();
  await f.put("init.m4s","init.m4s",a.writer);
  await Promise.all(a.jobs);
  assert.equal(m.finishes,1);
  assert.equal((await leaseState(f)).owner,successor);
  assert.equal((await f.journal())[0]?.status,"uploading");
  assert.equal(f.bee.started.length,1);
});

test("paid lease: partition stops intake, then the waiting request takes over",{timeout:300_000},async t=>{
  const {m,wrap}=leaseMeter(), f=await start(t,undefined,wrap), hold=f.gate(Infinity);
  const clock=leaseClock(t);
  const a=f.installed(), b=f.installed();
  f.bee.control.beforeFile=async()=>hold.promise;
  await f.put("init.m4s","init.m4s",a.writer);
  await until(()=>f.bee.started.length===1);
  const initial=await leaseState(f);
  clock.run(6400); // Past the 6 s intake.
  await f.put(segment(1),segment(1),b.writer);
  await pause(650);
  assert.equal(f.bee.started.length,1);
  assert.equal((await leaseState(f)).owner,initial.owner);
  // The first request is now too old for another turn, but its lease is still
  // valid. Otherwise both requests could claim at the moment of release.
  clock.run(4000);
  hold.release();
  await Promise.all([...a.jobs,...b.jobs]);
  assert.deepEqual(f.bee.ack,[sha(bytes("init.m4s")),digest(1)]);
  assert.equal(m.claims,2);
  assert.equal(m.releases,2);
  assert.equal(m.renewals,0);
});

// A client timeout does not cancel an accepted storage operation. Run
// the same handoff with acceptance on each side of the lost response.
for (const outcome of ["late acceptance","hidden acceptance","gateway lost response"] as const) {
  test("paid SOC: unresolved handoff with "+outcome,async t=>{
    const {m,wrap}=leaseMeter(), f=await start(t,undefined,wrap);
    // After 30 s the same bytes may be sent again, so the test decides how old the write is.
    const clock=leaseClock(t), hanging=latch();
    await f.put("init.m4s");
    await f.put(segment(1));
    await f.play(1);
    await f.drain();
    await f.put(segment(2));
    await f.drain();
    const {bee}=f, allow=latch();
    const source=manifest(2), closing=manifest(3,true);
    const expected=sha(bytes(render(source)));
    const startAt=Date.now(), initialClaims=m.claims;
    let calls=0, sentAt=0, overlaps=0, stored=0, aborted=false, visible=false;
    const storage:Promise<Response>[]=[];
    const facts:unknown[]=[];
    bee.control.soc=async(signal,commit)=>{
      const ordinal=++calls;
      if(ordinal>2) facts.push({ordinal,ageMs:Date.now()-sentAt});
      if(ordinal===1) return Response.json({message:"explicit refusal"},{status:503});
      if(ordinal!==2){
        if(!visible){overlaps++;return Response.json({message:"parallel SOC"},{status:409});}
        return commit();
      }
      sentAt=Date.now();
      const row=(await snapshots(f)).at(-1)!;
      const lease=await leaseState(f);
      facts.push({ordinal,claim:m.claims-initialClaims,ageMs:Date.now()-startAt,
        leaseMs:lease.expires-Date.now(),sequence:row.sequence,slot:row.feedIndex,digest:row.payloadSha256});
      const accept=async()=>{const r=await commit();stored++;return r;};
      if(outcome!=="late acceptance"){
        bee.control.hideChunks=true;
        storage.push(accept());
        await storage[0];
        // The installed proxy translates a malformed success response to 502.
        if(outcome==="gateway lost response") return Response.json({message:"bad gateway"},{status:502});
        throw new DOMException("The operation was aborted due to timeout","TimeoutError");
      }
      storage.push(allow.promise.then(accept));
      // Use the actual request's abort signal. The storage operation is
      // independent and can finish after all request work has settled.
      return new Promise<never>((_,reject)=>{
        const cancel=()=>{aborted=true;reject(signal.reason);};
        if(signal.aborted)cancel();
        else signal.addEventListener("abort",cancel,{once:true});
        hanging.release();
      });
    };
    const first=f.installed();
    try {
      const sent=f.put("live.m3u8",source,first.writer);
      if(outcome==="late acceptance"){
        await Promise.race([hanging.promise,sent.then(()=>Promise.all(first.jobs))]);
        clock.run(20_000);
      }
      await sent;
      await Promise.all(first.jobs);
      assert.equal(calls,2,"retry explicit refusal once, never retry ambiguous delivery");
      assert.equal(aborted,outcome==="late acceptance");
      const outstanding=(await snapshots(f))[1]!;
      assert.equal(outstanding.feedIndex,index(1));
      assert.equal(outstanding.payloadSha256,expected);
      assert.equal(stored,outcome==="late acceptance"?0:1);
      assert.equal((await leaseState(f)).owner,null);
      clock.age(sentAt+29_000-Date.now());
      const before=bee.control.exactReads;
      const retry=f.installed(), next=f.installed(), tail=f.installed();
      await f.put("live.m3u8",source,retry.writer);
      await f.put(segment(3),segment(3),next.writer);
      await f.put("live.m3u8",closing,tail.writer);
      await Promise.all([...retry.jobs,...next.jobs,...tail.jobs]);
      assert.ok(bee.control.exactReads>before,"successor did not check the outstanding slot");
      assert.ok(bee.ack.includes(digest(3)));
      assert.equal(overlaps,0);
      assert.equal(calls,2);
      const pending=(await snapshots(f))[1]!;
      assert.equal(pending.sequence,outstanding.sequence);
      assert.equal(pending.feedIndex,index(1));
      assert.equal(pending.payloadSha256,expected);
      assert.ok(["pending","uploading","failed"].includes(pending.status));
      const seal=await f.db.prepare("SELECT final_sequence FROM live_swarm_publications "+
        "WHERE community_id=? AND broadcast_id=?").bind(...f.scope).first();
      assert.equal(seal?.final_sequence,null);
      allow.release();
      await Promise.all(storage);
      bee.control.hideChunks=false;
      visible=true;
      const reads=bee.control.exactReads;
      if(outcome==="late acceptance") await f.recoverScheduled();
      else {
        const resume=f.installed();
        await f.put("live.m3u8",closing,resume.writer);
        await Promise.all(resume.jobs);
      }
      assert.ok(bee.control.exactReads>reads);
      const resolved=(await snapshots(f))[1]!;
      assert.equal(resolved.status,"confirmed");
      assert.equal(resolved.feedIndex,index(1));
      assert.equal(resolved.payloadSha256,expected);
      assert.deepEqual(bee.history,[render(manifest(1)),render(source),render(closing)]);
      await replay(f,render(closing));
      assert.equal(calls,3);
      assert.equal(stored,1);
      assert.deepEqual(bee.ack,[sha(bytes("init.m4s")),digest(1),digest(2),digest(3)]);
      t.diagnostic(JSON.stringify({outcome,facts,aborted,overlaps,stored,calls,seal:sha(bee.feeds[2]!)}));
    } finally {
      allow.release();
      await Promise.allSettled(storage);
      bee.control.hideChunks=false;
    }
  });
}

test("paid lease: a clipped second turn must yield the SOC before dispatch", {timeout:300_000}, async t => {
  const {m,wrap}=leaseMeter(), f=await start(t,undefined,wrap);
  const clock=leaseClock(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  assert.equal((await f.state()).admission,"live");
  const first=f.installed(), waiting=f.installed(), file=f.gate(Infinity);
  const wire=latch();
  let attempts=0, aborted=0, parallel=0, pending=false;
  const server:Promise<void>[]=[];
  f.bee.control.beforeFile=async hash=>{
    if(hash===digest(2))await file.promise;
  };
  f.bee.control.soc=async(signal,commit)=>{
    attempts++;
    if(pending){
      parallel++;
      return Response.json({message:"parallel SOC"},{status:409});
    }
    wire.release();
    pending=true;
    // Only the client stops on abort. The accepted write stays invisible
    // to the exact-index GET until the server commits it at 5488 ms.
    const reply=clock.after(5488).then(commit).finally(()=>{pending=false;});
    server.push(reply.then(()=>{}));
    return Promise.race([reply,new Promise<never>((_,reject)=>{
      const stop=()=>{aborted++;reject(new Error("fixture client timeout"));};
      if(signal.aborted)stop();
      else signal.addEventListener("abort",stop,{once:true});
    })]);
  };
  const prior=m.claims;
  try {
    await f.put(segment(2),segment(2),first.writer);
    await until(()=>f.bee.started.includes(digest(2)));
    await f.put("live.m3u8",manifest(2),waiting.writer);
    assert.equal(first.jobs.length,1);
    assert.equal(waiting.jobs.length,1);
    // Age both dispatches, keeping the first 22 s lease valid. At the
    // next claim there are about 3.3 s until cancellation, not 20 s.
    clock.age(20_700);
    file.release();
    const old=Promise.all([...first.jobs,...waiting.jobs]);
    await Promise.race([old,wire.promise]);
    assert.equal(attempts,0,"old request posted with a clipped signal");
    const fresh=f.installed();
    await f.put("live.m3u8",manifest(2),fresh.writer);
    await until(()=>attempts>0);
    // Pass the point where a clipped signal would end, and leave time for a
    // second POST, before the server commits.
    clock.run(3_400);
    await pause(650);
    clock.run(5_488-3_400);
    await Promise.all([old,...fresh.jobs]);
    await Promise.all(server);
    assert.equal(parallel,0,"a second POST reached a still-running SOC");
    assert.equal(aborted,0);
    assert.equal(attempts,1);
    assert.equal(m.claims-prior,2);
    assert.equal((await leaseState(f)).owner,null);
    assert.deepEqual(f.bee.history,[render(manifest(1)),render(manifest(2))]);
    assert.equal((await snapshots(f)).at(-1)?.status,"confirmed");
  } finally {
    file.release();
    clock.run(5_488);
    await Promise.allSettled(server);
  }
});

test("paid End: a cold request takes over an abandoned lease within the finalization window", async t => {
  const f = await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  assert.equal((await f.state()).admission, "live");
  // The last PUT committed its snapshot but its worker never started.
  // End is the only surviving request. There is no heartbeat or new PUT.
  const closing = manifest(1, true);
  await assert.rejects(f.put("live.m3u8", closing, f.installed(true).writer), /fixture registration refused/);
  const expires = Date.now() + 7_000;
  await f.db.prepare(
    "UPDATE live_swarm_publications SET lease_owner=?, lease_expires_at_ms=? WHERE community_id=? AND broadcast_id=?",
  ).bind(crypto.randomUUID(), expires, ...f.scope).run();
  f.bee.control.beforeFeedAck = async () => { assert.ok(Date.now() >= expires); };
  await replay(f, render(closing));
  assert.deepEqual(f.bee.history, [render(manifest(1)), render(closing)]);
  assert.equal((await leaseState(f)).owner, null);
});

test("paid End: one press can finish a slow final file followed by a slow feed write", async t => {
  const f = await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  assert.equal((await f.state()).admission, "live");
  // Neither operation stalls for 20 seconds. Their combined duration
  // exceeds that interval and the final snapshot depends on both.
  f.bee.control.beforeFile = async key => {
    if (key === digest(2)) await pause(11_000);
  };
  f.bee.control.beforeFeedAck = async slot => {
    if (slot === 1) await pause(12_000);
  };
  const last = f.installed(), closing = f.installed();
  await f.put(segment(2), segment(2), last.writer);
  await f.put("live.m3u8", manifest(2, true), closing.writer);
  await replay(f, render(manifest(2, true)));
  await Promise.all([...last.jobs, ...closing.jobs]);
  assert.deepEqual(f.bee.history, [render(manifest(1)), render(manifest(2, true))]);
  assert.equal(f.bee.started.filter(hash => hash === digest(2)).length, 1);
});

test("paid release: a second request wakes delivery during a slow direct file POST",async t=>{
  const f=await start(t),hold=f.gate();
  await f.put("init.m4s");
  await f.drain();
  f.bee.control.beforeFile=async key=>{if(key===digest(1))await hold.promise;};
  await f.put(segment(1),segment(1),f.worker());
  await until(()=>f.bee.started.includes(digest(1)));
  // Let the first worker enter its idle wait. A fresh request has a different
  // runtime and cannot resolve the lease holder's in-memory wake promise.
  await pause(250);
  await f.put(segment(2),segment(2),f.worker());
  await f.put("live.m3u8",manifest(2),f.worker());
  const limit=Date.now()+5_500;
  while(!f.bee.ack.includes(digest(2)) && Date.now()<limit)await pause(25);
  const overlapped=f.bee.ack.includes(digest(2));
  assert.equal(f.bee.feeds.length,0);
  hold.release();
  // Do not call drain here. It would start an extra pump and hide a lost wake.
  await until(()=>f.bee.feeds.length===1);
  assert.deepEqual(f.bee.history,[render(manifest(2))]);
  assert.ok(overlapped,"second request waited behind the lease holder's Bee file POST");
  assert.ok(f.bee.control.peak>=2 && f.bee.control.peak<=8);
});

test("paid closing: accepted ENDLIST fences new media before End, preserving exact retries",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  await f.play(1,true);
  await f.drain();
  await f.put(segment(1));
  await f.play(1,true);
  await assert.rejects(f.put(segment(2),segment(2),f.worker()),errorCode("live_media_order"));
  await f.drain();
  assert.equal(f.bee.started.length,2);
  assert.equal(f.bee.feeds.length,2);
  await replay(f,render(manifest(1,true)));
});

test("a finished paid replay still plays when the site came back with another writer",async t=>{
  const {createSwarmLiveTransport}=await import("../services/community-live-swarm.ts");
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  await f.play(1,true);
  await f.drain();
  await replay(f,render(manifest(1,true)));
  const next=createSwarmLiveTransport(f.db,f.media,{...f.config,paidOwner:"0x"+"7".repeat(40)},{recoverOnStart:false});
  t.after(()=>next.close());
  assert.equal(new TextDecoder().decode((await next.readPlaylist(f.view))!),render(manifest(1,true)));
  assert.deepEqual(await next.readMedia(f.view,segment(1)),bytes(segment(1)));
});

test("paid grace expiry keeps a verified prefix when the final upload never reached Bee",async t=>{
  const f=await crossing(t);
  // Simulate a worker that went away before recording the third receipt.
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='uploading',reference=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path=?").bind(...f.scope,segment(3)).run();
  f.bee.control.beforeFile=async()=>{throw new Error("fixture_file_lost");};
  await f.interrupt(41_000);
  await f.worker().recover();
  assert.equal((await f.state()).current.replayPending,undefined);
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(manifest(2,true))]);
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(2,true))));
});

test("paid resume after an abandoned camera init uses only the camera that recorded media",async t=>{
  const f=await crossing(t);
  for (const init of ["abandoned","restarted"]) {
    const {revision}=await f.interrupt(11_000);
    const epoch={id:crypto.randomUUID()};
    const port=f.worker();
    await f.route("/resume",JSON.stringify({revision}),port,epoch.id);
    await f.put("init.m4s",init,port,epoch);
    await f.drain();
    if(init==="abandoned")continue;
    await f.put(segment(1),"new-media",port,epoch);
    await f.put("live.m3u8",manifest(1,true),port,epoch);
    await f.drain();
    const expected=render(manifest(3))+'#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="'+uri(init)+
      '"\n#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:'+time(1)+"\n"+uri("new-media")+"\n#EXT-X-ENDLIST\n";
    await replay(f,expected,epoch.id);
  }
});

test("paid acknowledgement after a newer playlist in the same millisecond does not roll back the feed",async t=>{
  const f=await start(t);
  const at=Date.now();
  const post=(n:number,end=false)=>f.put("live.m3u8",manifest(n,end),f.worker(),{id:f.capture},at);
  await f.put("init.m4s");
  await f.put(segment(1));
  await post(1);
  await f.drain();
  await f.put(segment(2));
  await post(2,true);
  await f.drain();
  await post(1);
  await assert.rejects(post(1,true),errorCode("live_media_order"));
  await f.drain();
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(manifest(2,true))]);
  await replay(f,render(manifest(2,true)));
});

test("paid ingest: overlapping an earlier playlist cannot force a media retry or lose a segment",async t=>{
  const started=latch(),allow=latch();
  let writes=0;
  const f=await start(t,async key=>{
    if(key.includes("/swarm-version/") && key.endsWith("/"+segment(2))){
      writes++;
      started.release();
      await allow.promise;
    }
  });
  await f.put("init.m4s");
  await f.put(segment(1));
  const uploading=f.put(segment(2),segment(2),f.worker());
  try{
    await started.promise;
    await f.play(1);
  }finally{allow.release();}
  await uploading;
  assert.equal(writes,1);
  await f.play(2,true);
  await f.drain();
  await replay(f,render(manifest(2,true)));
});

test("paid ingest: changing the master retains each version once and refuses unknown stale bytes",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  const at=Date.now()-100;
  const submit=(content:string,time:number)=>f.put("master.m3u8",content,f.worker(),{id:f.capture},time);
  await submit("first",at);
  await submit("changed",at+1);
  await submit("first",at);
  await assert.rejects(submit("stale",at),errorCode("live_media_order"));
  await f.drain();
  const objects=await f.media.list({prefix:"live/"+f.view.communityId+"/broadcast/"+f.view.id+"/"});
  assert.equal(objects.objects.filter(o=>o.key.endsWith("/master.m3u8")).length,2);
  assert.equal((await f.journal()).filter(e=>e.kind==="master").length,2);
});

// Failure modes covered below: the POST never lands, lands late, is refused on
// a later try, meets different or unreadable bytes, loses its lease before the
// resend, or End is interrupted. Only an absent slot permits a resend.
const marker = "swarm_paid_soc_outstanding";
const closingPlaylist = (n:number, indirect:boolean) => indirect
  ? manifest(n,true).replace("#EXT-X-ENDLIST","#"+"r".repeat(3900)+"\n#EXT-X-ENDLIST") : manifest(n,true);
async function lostHandoff(t:TestContext, source=closingPlaylist(2,false)) {
  const now=Date.now, clock={elapsed:0};
  t.mock.method(Date,"now",()=>now()+clock.elapsed);
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.put(segment(2));
  await f.drain();
  assert.equal(f.bee.wire.length,1);
  f.bee.control.soc=async()=>{throw new TypeError("fixture dropped before acceptance");};
  await f.put("live.m3u8",source);
  await f.drain();
  const latest=async()=>(await snapshots(f)).at(-1)!;
  const intent=await latest();
  assert.equal(intent.status,"uploading");
  assert.ok(intent.error?.startsWith(marker));
  assert.equal(intent.feedIndex,index(1));
  assert.equal(f.bee.wire.length,2);
  const commits=()=>{f.bee.control.soc=async(_signal,commit)=>commit();};
  const same=async()=>{
    const row=await latest();
    assert.deepEqual([row.sequence,row.feedIndex,row.payloadSha256],[intent.sequence,intent.feedIndex,intent.payloadSha256]);
    assert.ok(f.bee.wire.slice(1).every(request=>request===f.bee.wire[1]),"a resend changed the original request");
    return row;
  };
  // The host page keeps pulsing while time passes, so the capture stays open.
  const forward=async(ms=31_000)=>{clock.elapsed+=ms;await f.interrupt(0);};
  const end=()=>f.route("/end","{}",f.installed().writer,f.capture);
  return {f,forward,source,intent,latest,commits,same,end};
}

for (const shape of ["direct","pointer","deployed marker"] as const) {
  test("paid SOC recovery: a dropped "+shape+" handoff is resent once with the same bytes and slot",async t=>{
    const {f,forward,source,intent,commits,same}=await lostHandoff(t,closingPlaylist(2,shape==="pointer"));
    const files=f.bee.started.length;
    commits();
    if(shape==="deployed marker") {
      // Rows written by the deployed release do not say when they were sent.
      await f.db.prepare("UPDATE live_swarm_publication_events SET error=? WHERE community_id=? AND broadcast_id=? AND sequence=?")
        .bind(marker,...f.scope,intent.sequence).run();
      await forward();
    }
    await f.recoverScheduled();
    assert.equal(f.bee.wire.length,2,"resent while the original request could still be running");
    assert.equal((await same()).status,"uploading");
    await forward();
    await f.recoverScheduled();
    assert.equal(f.bee.wire.length,3);
    assert.equal((await same()).status,"confirmed");
    assert.equal(f.bee.started.length,files,"an accepted file was uploaded again");
    assert.deepEqual(f.bee.history,[render(manifest(1)),render(source)]);
    await replay(f,render(source));
    assert.equal(f.bee.wire.length,3);
  });
}

test("paid SOC recovery: one End waits out the original request, then finishes",async t=>{
  const {f,forward,source,commits,same,end}=await lostHandoff(t);
  commits();
  const ended=end();
  void ended.catch(()=>{});
  await pause(1_000);
  assert.equal(f.bee.wire.length,2);
  await forward();
  assert.equal((await ended).broadcast?.state,"ended");
  assert.equal(f.bee.wire.length,3);
  assert.equal((await same()).status,"confirmed");
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(source)));
});

test("paid SOC recovery: a refused resend keeps the first handoff unknown until its bytes appear",async t=>{
  const {f,forward,source,intent,same}=await lostHandoff(t);
  let commit!:()=>Promise<Response>;
  f.bee.control.soc=async(_signal,accept)=>{commit=accept;return Response.json({message:"refused"},{status:503});};
  await forward();
  await f.recoverScheduled();
  assert.equal(f.bee.wire.length,3);
  const row=await same();
  assert.equal(row.status,"uploading");
  assert.ok(row.error?.startsWith(marker),"a refusal of the resend erased the first handoff");
  assert.notEqual(row.error,intent.error,"the next resend is not delayed");
  await f.recoverScheduled();
  assert.equal(f.bee.wire.length,3);
  await commit(); // The first request lands after all.
  await f.recoverScheduled();
  assert.equal((await same()).status,"confirmed");
  assert.equal(f.bee.wire.length,3);
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(source)]);
});

/** One confirmed playlist, then a saved closing playlist whose own request never started a worker.
 * Only End, or the scheduled run, can publish it. It is long enough to need its own file. */
async function unpublishedClose(t:TestContext, lateMedia=false) {
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  if(!lateMedia) await f.put(segment(2));
  await f.drain();
  if(lateMedia) await assert.rejects(f.put(segment(2),segment(2),f.installed(true).writer),/fixture registration refused/);
  const source=closingPlaylist(2,true), expected=render(source), reference=sha(bytes(expected));
  const pointer=JSON.stringify({schema:"pirate.live-playlist-reference/1",reference});
  await assert.rejects(f.put("live.m3u8",source,f.installed(true).writer),/fixture registration refused/);
  const latest=async()=>(await snapshots(f)).at(-1)!;
  assert.deepEqual([(await latest()).status,(await latest()).feedIndex,f.bee.wire.length],["pending",undefined,1]);
  f.bee.control.searches=f.bee.control.exactReads=0;
  const end=()=>f.route("/end","{}",f.installed().writer,f.capture);
  return {f,source,expected,reference,pointer,latest,end};
}
/** Write to a slot of this feed without the service, as an earlier request or another writer would. */
async function writeSlot(f:Fixture, slot:number, payload:string) {
  const {Bee,FeedIndex,PrivateKey,Topic}=await import("@ethersphere/bee-js");
  const row=await f.db.prepare("SELECT feed_topic AS topic FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?")
    .bind(...f.scope).first<{topic:string}>();
  await new Bee(origin).feed.makeWriter(new Topic(row!.topic),new PrivateKey(sha(bytes("public test fixture only"))))
    .uploadPayload(batch.slice(2),payload,{index:FeedIndex.fromBigInt(BigInt(slot))});
  f.bee.wire.pop();
}

test("paid End: feed searches slower than a turn do not stop the closing playlist",async t=>{
  const {f,expected,latest,end}=await unpublishedClose(t);
  f.bee.control.beforeFeed=async()=>{await pause(8_000);};
  const started=Date.now();
  assert.equal((await end()).broadcast?.state,"ended");
  const elapsed=Date.now()-started, row=await latest();
  assert.ok(elapsed<20_000,"End left its first window after "+elapsed+" ms");
  assert.deepEqual([row.status,row.feedIndex],["confirmed",index(1)]);
  assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
  assert.equal(f.bee.wire.length,2);
  t.diagnostic(JSON.stringify({elapsed,searches:f.bee.control.searches}));
});

test("paid End: refused feed searches do not stop the closing playlist",async t=>{
  const {f,expected,latest,end}=await unpublishedClose(t);
  // The node recovers once the closing slot is written. End still checks the feed after that.
  f.bee.control.beforeFeed=async()=>{
    if(f.bee.wire.length<2) return Response.json({message:"unavailable"},{status:503});
  };
  assert.equal((await end()).broadcast?.state,"ended");
  assert.deepEqual([(await latest()).status,(await latest()).feedIndex],["confirmed",index(1)]);
  assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
  assert.equal(f.bee.wire.length,2);
});

test("paid End: a playlist file that outlasts its turn is sent in the next one without reading the empty slot",async t=>{
  const {f,expected,reference,latest,end}=await unpublishedClose(t);
  let readsBeforeSend=-1;
  f.bee.control.beforeFile=async key=>{if(key===reference) await pause(6_500);};
  f.bee.control.beforeChunk=async()=>{await pause(8_000);};
  f.bee.control.soc=async(_signal,commit)=>{readsBeforeSend=f.bee.control.exactReads;return commit();};
  assert.equal((await end()).broadcast?.state,"ended");
  assert.equal(readsBeforeSend,0);
  assert.deepEqual([(await latest()).status,(await latest()).feedIndex],["confirmed",index(1)]);
  assert.equal(f.bee.started.filter(key=>key===reference).length,1,"the playlist file was uploaded again");
  assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
  assert.equal(f.bee.wire.length,2);
});

test("paid End: every storage call taking 8 s still ends in one press with one feed write",async t=>{
  const {f,expected,reference,latest,end}=await unpublishedClose(t);
  const slow=async()=>{await pause(8_000);};
  Object.assign(f.bee.control,{beforeFile:slow,beforeFeed:slow,beforeChunk:slow,beforeObject:slow,
    soc:async(_signal:AbortSignal,commit:()=>Promise<Response>)=>{await slow();return commit();}});
  const started=Date.now();
  assert.equal((await end()).broadcast?.state,"ended");
  const elapsed=Date.now()-started;
  assert.ok(elapsed<60_000,"End took "+elapsed+" ms");
  assert.equal((await latest()).status,"confirmed");
  assert.equal(f.bee.started.filter(key=>key===reference).length,1);
  assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
  assert.equal(f.bee.wire.length,2);
  t.diagnostic(JSON.stringify({elapsed}));
});

for (const fault of ["missing slot","unavailable slot","missing file"] as const) {
  test("paid End: reads the closing playlist again after a "+fault,async t=>{
    const {f,expected,latest,end}=await unpublishedClose(t);
    let failed=0;
    const twice=async()=>{
      if(f.bee.wire.length===2 && failed<2) {
        failed++;
        return Response.json({message:"not ready"},{status:fault==="unavailable slot"?503:404});
      }
    };
    if(fault==="missing file") f.bee.control.beforeObject=twice;
    else f.bee.control.beforeChunk=twice;
    assert.equal((await end()).broadcast?.state,"ended");
    assert.equal(failed,2);
    assert.equal((await latest()).status,"confirmed");
    assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
    assert.equal(f.bee.wire.length,2);
  });
}

test("paid End: a feed search that never answers does not matter",{timeout:60_000},async t=>{
  const {f,expected,end}=await unpublishedClose(t);
  f.bee.control.beforeFeed=()=>new Promise<never>(()=>{});
  assert.equal((await end()).broadcast?.state,"ended");
  assert.equal(f.bee.control.searches,0);
  assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
});

test("paid End: a closing playlist that cannot be read back is refused, and the next End only reads",async t=>{
  const {f,expected,latest,end}=await unpublishedClose(t);
  f.bee.control.beforeChunk=async()=>Response.json({message:"unavailable"},{status:503});
  const started=Date.now();
  await assert.rejects(end(),errorCode("live_final_playlist_unconfirmed"));
  assert.ok(Date.now()-started<45_000);
  assert.ok(f.bee.control.exactReads>2);
  assert.equal((await latest()).status,"confirmed");
  assert.equal((await f.state()).admission,"live");
  const uploads=f.bee.started.length;
  f.bee.control.beforeChunk=async()=>{};
  // The capture kept its pulse while End was waiting.
  await f.interrupt(0);
  assert.equal((await end()).broadcast?.state,"ended");
  assert.deepEqual([f.bee.wire.length,f.bee.started.length],[2,uploads]);
  assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
});

for (const wrong of ["slot","file"] as const) {
  test("paid End: different bytes in the closing "+wrong+" are refused at once",async t=>{
    const {f,reference,latest,end}=await unpublishedClose(t);
    let swapped=false;
    if(wrong==="file") f.bee.control.beforeObject=async()=>{
      f.bee.files.set(reference,bytes(render(manifest(2,true))));
    };
    else f.bee.control.beforeChunk=async()=>{
      if(swapped || f.bee.wire.length<2) return;
      swapped=true;
      // The same key signs other bytes for the same slot.
      f.bee.chunks.delete([...f.bee.chunks.keys()].at(-1)!);
      await writeSlot(f,1,render(manifest(2,true)));
    };
    await assert.rejects(end(),errorCode("live_final_playlist_unconfirmed"));
    assert.equal(f.bee.control.exactReads,1,"End read a known mismatch again");
    assert.equal(f.bee.wire.length,2);
    assert.equal((await latest()).status,"confirmed");
    const seal=await f.db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?")
      .bind(...f.scope).first();
    assert.equal(seal?.final_sequence,null);
    assert.equal((await f.state()).admission,"live");
  });
}

test("paid End: a closing playlist that arrives between reads is the one that is sealed",async t=>{
  const f=await start(t), closing=manifest(2,true);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  let arrived=false;
  f.bee.control.beforeChunk=async()=>{
    if(arrived) return;
    arrived=true;
    await f.put(segment(2));
    await f.put("live.m3u8",closing);
    return Response.json({message:"not found"},{status:404});
  };
  const ended=await f.route("/end","{}",f.installed().writer,f.capture);
  assert.equal(ended.broadcast?.state,"ended");
  const last=(await snapshots(f)).at(-1)!;
  assert.deepEqual([last.status,last.feedIndex],["confirmed",index(1)]);
  const seal=await f.db.prepare("SELECT final_sequence,final_feed_index,final_payload_sha256 FROM live_swarm_publications "+
    "WHERE community_id=? AND broadcast_id=?").bind(...f.scope).first();
  assert.deepEqual({...seal},{final_sequence:last.sequence,final_feed_index:index(1),final_payload_sha256:last.payloadSha256});
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(closing)]);
});

test("paid End: a read that never answers cannot pass the 60 s limit",async t=>{
  const {f,reference,latest,end}=await unpublishedClose(t,true);
  // Three slow writes in a row confirm the closing playlist about 45 s in. A read may then take 20 s.
  f.bee.control.beforeFile=async key=>{if(key===digest(2) || key===reference) await pause(15_000);};
  f.bee.control.soc=async(_signal,commit)=>{await pause(15_000);return commit();};
  f.bee.control.beforeChunk=()=>new Promise<never>(()=>{});
  const started=Date.now();
  await assert.rejects(end(),errorCode("live_final_playlist_unconfirmed"));
  const elapsed=Date.now()-started;
  assert.equal((await latest()).status,"confirmed");
  assert.ok(elapsed>50_000 && elapsed<62_000,"End took "+elapsed+" ms");
  assert.equal(f.bee.wire.length,2);
  t.diagnostic(JSON.stringify({elapsed}));
});

for (const saved of ["an older release","a refused request"] as const) {
  test("paid feed slot: a row left by "+saved+" is read before anything is sent",async t=>{
    const {f,expected,reference,pointer,latest,end}=await unpublishedClose(t);
    if(saved==="an older release") {
      // Its request landed, but the row has no mark to say that it was sent.
      f.bee.files.set(reference,bytes(expected));
      await writeSlot(f,1,pointer);
      await f.db.prepare("UPDATE live_swarm_publication_events SET status='uploading',attempts=1,error=NULL,reference=?,feed_index=?,"+
        "payload_sha256=? WHERE community_id=? AND broadcast_id=? AND sequence=?")
        .bind(reference,index(1),sha(bytes(pointer)),...f.scope,(await latest()).sequence).run();
    } else {
      let sent=0;
      f.bee.control.soc=async(_signal,commit)=>{
        const reply=await commit();
        return ++sent===1 ? Response.json({message:"refused"},{status:503}) : reply;
      };
    }
    // The fixture refuses a second write to a used slot, and fails the test for it.
    assert.equal((await end()).broadcast?.state,"ended");
    assert.deepEqual([(await latest()).status,(await latest()).feedIndex],["confirmed",index(1)]);
    assert.deepEqual(f.bee.history,[render(manifest(1)),expected]);
    assert.equal(f.bee.wire.length,saved==="an older release"?1:2);
  });
}

test("paid feed slot: the first playlist searches past foreign entries, and later writers continue from the journal",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.drain();
  const foreign="#EXTM3U\n# foreign\n";
  await writeSlot(f,0,foreign);
  await f.play(1);
  await f.drain();
  assert.equal((await snapshots(f)).at(-1)!.feedIndex,index(1));
  assert.ok(f.bee.control.searches>0,"an empty journal did not search");
  const searches=f.bee.control.searches;
  for(const n of [2,3]) {
    // Each request is a new writer, as after a restart.
    const cold=f.worker();
    await f.put(segment(n),segment(n),cold);
    await f.put("live.m3u8",manifest(n,n===3),cold);
    await f.drain();
    assert.equal((await snapshots(f)).at(-1)!.feedIndex,index(n));
  }
  assert.equal(f.bee.control.searches,searches);
  assert.deepEqual(f.bee.history,[foreign,render(manifest(1)),render(manifest(2)),render(manifest(3,true))]);
  await replay(f,render(manifest(3,true)));
});

for (const status of ["failed","skipped"] as const) {
  test("paid feed slot: a "+status+" row that still holds a slot makes the next playlist search",async t=>{
    const f=await start(t);
    await f.put("init.m4s");
    for(const n of [1,2]) {
      await f.put(segment(n));
      await f.play(n);
      await f.drain();
    }
    const [first]=await snapshots(f);
    await f.db.prepare("UPDATE live_swarm_publication_events SET status=? WHERE community_id=? AND broadcast_id=? AND sequence=?")
      .bind(status,...f.scope,first!.sequence).run();
    // Another write is already public after the last confirmed one. Only a search can see it.
    await writeSlot(f,2,"#EXTM3U\n# unknown\n");
    const searches=f.bee.control.searches;
    await f.put(segment(3));
    await f.play(3);
    await f.drain();
    assert.ok(f.bee.control.searches>searches);
    assert.equal((await snapshots(f)).at(-1)!.feedIndex,index(3));
  });
}

test("paid feed slot: an older copy of the journal cannot write over the feed",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  await f.put(segment(2));
  await f.play(2);
  await f.drain();
  // Return to just before the second write. The feed keeps it. No pulse has reached this copy since.
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='pending',attempts=0,error=NULL,reference=NULL,feed_index=NULL,"+
    "payload_sha256=NULL,confirmed_at_ms=NULL WHERE community_id=? AND broadcast_id=? AND sequence=?")
    .bind(...f.scope,(await snapshots(f)).at(-1)!.sequence).run();
  await f.interrupt(41_000);
  await assert.rejects(f.route("/end","{}",f.installed().writer,f.capture),errorCode("live_capture_expired"));
  await assert.rejects(f.put(segment(3)),errorCode("live_capture_expired"));
  await f.recoverScheduled();
  await f.recoverScheduled();
  assert.equal(f.bee.wire.length,2);
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(manifest(2))]);
  assert.equal((await f.state()).current.replayPending,true);
});

for (const slot of ["different","unreadable"] as const) {
  test("paid SOC recovery: a slot with "+slot+" bytes is never rewritten or skipped",async t=>{
    const {f,forward,source,commits,same,end}=await lostHandoff(t);
    commits();
    if(slot==="different") {
      const {Bee,FeedIndex,PrivateKey,Topic}=await import("@ethersphere/bee-js");
      const row=await f.db.prepare("SELECT feed_topic AS topic FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?")
        .bind(...f.scope).first<{topic:string}>();
      await new Bee(origin).feed.makeWriter(new Topic(row!.topic),new PrivateKey(sha(bytes("public test fixture only"))))
        .uploadPayload(batch.slice(2),"#EXTM3U\n# different\n",{index:FeedIndex.fromBigInt(1n)});
      f.bee.wire.pop();
    } else f.bee.control.beforeChunk=async()=>Response.json({message:"unavailable"},{status:503});
    await forward();
    const reads=f.bee.control.exactReads;
    const refused=assert.rejects(end(),errorCode("live_final_playlist_unconfirmed"));
    await until(()=>f.bee.control.exactReads>reads+2);
    await pause(250);
    await forward(61_000);
    await refused;
    const row=await same();
    assert.equal(row.status,"uploading");
    assert.ok(row.error?.startsWith(marker));
    assert.equal(f.bee.wire.length,2);
    if(slot==="different") return;
    f.bee.control.beforeChunk=async()=>{};
    await replay(f,render(source));
    assert.equal(f.bee.wire.length,3);
  });
}

test("paid SOC recovery: a worker that lost its lease during the last read cannot resend",async t=>{
  const {f,forward,commits,same}=await lostHandoff(t);
  commits();
  await forward();
  const successor=crypto.randomUUID();
  let reads=0;
  f.bee.control.beforeChunk=async()=>{
    if(++reads===3) await f.db.prepare("UPDATE live_swarm_publications SET lease_owner = ?, lease_expires_at_ms = ? "+
      "WHERE community_id=? AND broadcast_id=?").bind(successor,Date.now()+8_000,...f.scope).run();
  };
  await f.recoverScheduled();
  assert.equal(reads,3);
  assert.equal(f.bee.wire.length,2);
  assert.equal((await same()).status,"uploading");
  assert.equal((await leaseState(f)).owner,successor);
});

test("paid SOC recovery: an End interrupted by a second lost reply resumes the same write",async t=>{
  const {f,forward,source,commits,same,end}=await lostHandoff(t);
  await forward();
  const refused=assert.rejects(end(),errorCode("live_final_playlist_unconfirmed"));
  await until(()=>f.bee.wire.length===3);
  await pause(250);
  await forward(61_000);
  await refused;
  assert.equal((await same()).status,"uploading");
  assert.equal((await f.state()).admission,"live");
  commits();
  await replay(f,render(source));
  assert.equal((await same()).status,"confirmed");
  assert.equal(f.bee.wire.length,4);
  assert.deepEqual(f.bee.history,[render(manifest(1)),render(source)]);
});

test("paid media recovery: an acknowledged segment returns after an outage without another PUT",async t=>{
  const now=Date.now, clock={elapsed:0};
  t.mock.method(Date,"now",()=>now()+clock.elapsed);
  const f=await start(t);
  let offline=true;
  f.bee.control.beforeFile=async key=>{if(offline && key===digest(2)) throw new TypeError("fixture node offline");};
  const media=async()=>(await f.journal()).find(row=>row.path===segment(2))!;
  const tries=()=>f.bee.started.filter(key=>key===digest(2)).length;
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.put(segment(2));
  await f.play(2,true);
  await until(async()=>(await media()).status==="failed");
  await until(async()=>(await leaseState(f)).owner===null);
  assert.equal(tries(),3);
  const {sequence}=await media();
  await f.recoverScheduled();
  assert.equal(tries(),3,"retried without a delay");
  // A long outage uses a fixed number of attempts, however often it is woken.
  const counts:number[]=[];
  for(let i=0;i<10;i++) {
    clock.elapsed+=31_000;
    await f.interrupt(0);
    await f.recoverScheduled();
    counts.push(tries());
  }
  assert.ok(counts[0]!>3,"a failed segment was never reopened");
  assert.equal(counts.at(-1),counts.at(-2),"retries are unbounded");
  offline=false;
  await replay(f,render(manifest(2,true)));
  assert.equal((await media()).sequence,sequence);
  assert.equal((await f.journal()).filter(row=>row.path===segment(2)).length,1);
  assert.equal(tries(),counts.at(-1)!+1);
});

test("paid grace expiry: a newer playlist that never got a feed slot does not hide the confirmed recording",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.put(segment(2));
  await f.drain();
  // The last segment never reaches Bee, so the newest playlist stays pending.
  f.bee.control.beforeFile=async reference=>{ if(reference===digest(3)) throw new Error("fixture_file_lost"); };
  await f.put(segment(3));
  await f.play(3);
  await f.drain();
  const before=await snapshots(f);
  assert.deepEqual(before.map(row=>[row.status,row.feedIndex]),[["confirmed",index(0)],["pending",undefined]]);
  await f.interrupt(41_000);
  await f.worker().recover();
  const {current,admission}=await f.state();
  assert.equal(admission,"ended");
  assert.equal(current.endReason,"grace_expired");
  assert.equal(current.replayPending,undefined,"the confirmed recording was not recovered");
  const closed=render(manifest(2,true));
  assert.deepEqual(f.bee.history,[render(manifest(1)),closed]);
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(closed));
  assert.deepEqual((await snapshots(f)).map(row=>row.status),["confirmed","skipped","confirmed"]);
  await f.worker().recover();
  assert.equal(f.bee.wire.length,2);
});

test("paid grace expiry: a confirmed recording still waiting for admission survives a newer unsent playlist",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  f.bee.control.beforeFile=async reference=>{ if(reference===digest(2)) throw new Error("fixture_file_lost"); };
  await f.put(segment(2));
  await f.play(2);
  await f.drain();
  await f.interrupt(41_000);
  // The process stopped after the feed receipt but before the admission write.
  await f.db.prepare("UPDATE live_broadcasts SET admission_state='preparing',admitted_at_ms=NULL "+
    "WHERE community_id=? AND broadcast_id=?").bind(...f.scope).run();
  await f.worker().recover();
  assert.equal((await f.state()).admission,"live");
  await f.worker().recover();
  assert.equal((await f.state()).admission,"ended");
  assert.equal((await f.state()).current.replayPending,undefined);
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(1,true))));
  assert.equal(f.bee.wire.length,2);
});

test("paid grace expiry: a newer playlist whose feed write may have landed still blocks another write",async t=>{
  const {f}=await lostHandoff(t);
  await f.interrupt(41_000);
  await f.worker().recover();
  assert.equal((await f.state()).admission,"ended");
  assert.equal((await f.state()).current.replayPending,true);
  assert.equal(f.bee.wire.length,2);
});

// The host's page is lost while segment 2, which the site had accepted, is not stored yet.
for (const storage of ["answers again","still refuses","never answers"] as const) {
  test("paid grace expiry: an accepted segment gets one last try when storage "+storage,async t=>{
    const f=await crossing(t);
    // Segment 3 reached Bee while segment 2 was still uploading.
    await f.db.prepare("UPDATE live_swarm_publication_events SET status='uploading',reference=NULL "+
      "WHERE community_id=? AND broadcast_id=? AND path=?").bind(...f.scope,segment(2)).run();
    const logged:string[]=[];
    t.mock.method(console,"error",(line:unknown)=>{logged.push(String(line));});
    if(storage==="still refuses") f.bee.control.beforeFile=async()=>{throw new Error("fixture_file_lost");};
    // Only the service's own limit ends this one.
    if(storage==="never answers") f.bee.control.beforeFile=(_digest,signal)=>new Promise((_,reject)=>{
      signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
    });
    const before=f.bee.started.length;
    await f.interrupt(41_000);
    await finishesWithin(f.worker().recover(),35_000,"the last try has no limit");
    const {current,admission}=await f.state();
    assert.equal(admission,"ended");
    assert.equal(current.replayPending,undefined,"the confirmed recording was not recovered");
    const kept=storage==="answers again" ? 3 : 1;
    assert.deepEqual(f.bee.history,[render(manifest(1)),render(manifest(kept,true))]);
    assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(kept,true))));
    const tries=f.bee.started.length-before;
    assert.equal(tries,storage==="still refuses" ? 3 : 1);
    await f.worker().recover();
    assert.equal(f.bee.started.length-before,tries,"tried again after the close");
    assert.deepEqual(logged.filter(line=>line.includes("live_replay_ends_at_gap")).map(line=>JSON.parse(line)),
      kept===3 ? [] : [{level:"error",event:"live_replay_ends_at_gap",broadcastId:f.view.id,segments:1,lost:2}]);
  });
}

for (const saved of ["never sent","sent and dropped","sent with a lost reply"] as const) {
  test("paid grace expiry: a feed write "+saved+" is settled, then the replay closes",async t=>{
    // The host vanished while recording, so recovery has to write the closing playlist.
    const {f,forward,commits,source}=await lostHandoff(t,manifest(2));
    commits();
    if(saved==="never sent") await f.db.prepare("UPDATE live_swarm_publication_events SET error='swarm_paid_soc_unsent' "+
      "WHERE community_id=? AND broadcast_id=? AND status='uploading' AND kind='playlist'").bind(...f.scope).run();
    if(saved==="sent with a lost reply") {
      // The resend commits on Bee. Only its reply is lost.
      f.bee.control.soc=async(_signal,commit)=>{await commit();throw new TypeError("fixture lost reply");};
      await forward();
      await f.recoverScheduled();
      commits();
      assert.equal(f.bee.feeds.length,2);
      assert.equal((await snapshots(f)).at(-1)!.status,"uploading");
    }
    await f.interrupt(41_000);
    await f.worker().recover();
    assert.equal((await f.state()).admission,"ended");
    if(saved==="sent and dropped") {
      assert.equal((await f.state()).current.replayPending,true);
      assert.equal(f.bee.wire.length,2,"sent again before the first request had its quiet period");
      await forward();
      await f.worker().recover();
    }
    assert.equal((await f.state()).current.replayPending,undefined,"the replay never closed");
    const closed=render(manifest(2,true));
    assert.deepEqual(f.bee.history,[render(manifest(1)),render(source),closed]);
    assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(closed));
    assert.deepEqual((await snapshots(f)).map(row=>[row.status,row.feedIndex]),
      [["confirmed",index(0)],["confirmed",index(1)],["confirmed",index(2)]]);
    const writes=f.bee.wire.length;
    await f.worker().recover();
    assert.equal(f.bee.wire.length,writes);
  });
}

test("paid replay deadline: a feed write that never settled is closed with its lost replay",async t=>{
  const {f,forward}=await lostHandoff(t);
  await f.interrupt(41_000);
  await f.worker().recover();
  assert.equal((await f.state()).current.replayPending,true);
  await forward(73*3_600_000);
  await f.worker().recover();
  const current=(await f.state()).current as LiveBroadcastView & {replayLostAtMs?:number};
  assert.equal(current.replayPending,undefined);
  assert.ok(current.replayLostAtMs);
  assert.deepEqual((await snapshots(f)).map(row=>row.status),["confirmed","skipped"]);
  await upgradeCheck(t,f);
});

type ClosingIntent = {index:string;hash:string;reference?:string;sentAtMs?:number;resends?:number;nextAtMs?:number;stoppedAtMs?:number};
// The process stops after the closing intent commits. With "before upload"
// nothing reached Bee; with "after upload" Bee has the bytes, the reply is lost.
async function interruptedClose(t:TestContext, stop:"before upload"|"after upload"|"dropped upload", indirect=false) {
  const now=Date.now, clock={elapsed:0}, crash={armed:stop==="before upload"};
  t.mock.method(Date,"now",()=>now()+clock.elapsed);
  const f=await start(t,undefined,db=>new Proxy(db,{get(target,name){
    if(name!=="prepare") {
      const value=Reflect.get(target,name);
      return typeof value==="function" ? value.bind(target) : value;
    }
    return (sql:string)=>{
      const statement=target.prepare(sql);
      if(!crash.armed || !sql.includes("'$.recovery.intent',json(?)")) return statement;
      return {bind:(...args:unknown[])=>({run:async()=>{
        await statement.bind(...args).run();
        crash.armed=false;
        throw new Error("fixture_crash_before_upload");
      }})};
    };
  }}));
  const source=indirect ? manifest(1).replace("#EXTINF","#"+"r".repeat(3900)+"\n#EXTINF") : manifest(1);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.put("live.m3u8",source);
  await f.drain();
  assert.equal(f.bee.wire.length,1);
  await f.interrupt(41_000);
  if(stop==="after upload") f.bee.control.beforeFeedAck=async()=>{
    f.bee.control.hideChunks=true;
    throw new TypeError("fixture lost reply");
  };
  if(stop==="dropped upload") f.bee.control.soc=async()=>{throw new TypeError("fixture dropped before acceptance");};
  await f.worker().recover();
  const intent=async()=>((await f.state()).current as unknown as {recovery?:{intent?:ClosingIntent}}).recovery?.intent;
  const saved=await intent();
  assert.ok(saved);
  assert.equal(saved.index,index(1));
  assert.equal((await f.state()).current.replayPending,true);
  assert.equal(f.bee.wire.length,stop==="before upload"?1:2);
  f.bee.control.soc=async(_signal,commit)=>commit();
  const pending=async()=>(await f.state()).current.replayPending;
  const closed=render(source+"#EXT-X-ENDLIST\n");
  const finished=async()=>{
    assert.equal(await pending(),undefined);
    assert.equal(f.bee.feeds.length,2);
    assert.equal(sha(f.bee.feeds[1]!),saved.hash,"the published bytes differ from the committed intent");
    assert.deepEqual(f.bee.history,[render(source),closed]);
    const last=(await snapshots(f)).at(-1)!;
    assert.deepEqual([last.status,last.feedIndex,last.payloadSha256],["confirmed",saved.index,saved.hash]);
    assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(closed));
  };
  return {f,intent,saved,pending,finished,forward:(ms=31_000)=>{clock.elapsed+=ms;}};
}

for (const shape of ["direct","pointer"] as const) {
  test("paid grace recovery: a "+shape+" close that crashed before its upload is sent once from the saved intent",async t=>{
    const {f,forward,pending,finished}=await interruptedClose(t,"before upload",shape==="pointer");
    const files=f.bee.started.length;
    await f.worker().recover();
    assert.equal(f.bee.wire.length,1,"sent while the first request could still be running");
    assert.equal(await pending(),true);
    forward();
    await f.worker().recover();
    assert.equal(f.bee.wire.length,2,"the committed close was never sent");
    await finished();
    assert.equal(f.bee.started.length,files,"an accepted file was uploaded again");
    forward();
    await f.worker().recover();
    assert.equal(f.bee.wire.length,2);
  });
}

test("paid grace recovery: a close already at its saved index is confirmed without another write",async t=>{
  const {f,forward,finished}=await interruptedClose(t,"after upload");
  f.bee.control.hideChunks=false;
  forward();
  await f.worker().recover();
  assert.equal(f.bee.wire.length,2);
  await finished();
});

test("paid grace recovery: the feed showing the close outweighs a missing exact slot",async t=>{
  const {f,forward,pending,finished}=await interruptedClose(t,"after upload");
  forward();
  await f.worker().recover();
  assert.equal(f.bee.wire.length,2);
  assert.equal(await pending(),true);
  f.bee.control.hideChunks=false;
  await f.worker().recover();
  assert.equal(f.bee.wire.length,2);
  await finished();
});

for (const read of ["first","last"] as const) {
  test("paid grace recovery: an unreadable "+read+" readback sends nothing until the slot is proven empty",async t=>{
    const {f,forward,pending,finished}=await interruptedClose(t,"before upload");
    forward();
    let reads=0;
    f.bee.control.beforeChunk=async()=>{
      if(++reads===(read==="first"?1:3)) return Response.json({message:"unavailable"},{status:503});
    };
    await f.worker().recover();
    assert.equal(reads,read==="first"?1:3);
    assert.equal(f.bee.wire.length,1);
    assert.equal(await pending(),true);
    f.bee.control.beforeChunk=async()=>{};
    await f.worker().recover();
    assert.equal(f.bee.wire.length,2);
    await finished();
  });
}

test("paid grace recovery: different bytes at the saved index are never overwritten or skipped",async t=>{
  const {f,forward,pending,intent,saved}=await interruptedClose(t,"before upload");
  const {Bee,FeedIndex,PrivateKey,Topic}=await import("@ethersphere/bee-js");
  const row=await f.db.prepare("SELECT feed_topic AS topic FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?")
    .bind(...f.scope).first<{topic:string}>();
  await new Bee(origin).feed.makeWriter(new Topic(row!.topic),new PrivateKey(sha(bytes("public test fixture only"))))
    .uploadPayload(batch.slice(2),"#EXTM3U\n# different\n",{index:FeedIndex.fromBigInt(1n)});
  assert.equal(f.bee.wire.length,2);
  forward();
  await f.worker().recover();
  assert.equal(f.bee.wire.length,2);
  assert.equal(await pending(),true);
  assert.deepEqual(await intent(),saved);
});

test("paid grace recovery: competing recoveries send a missing close once",async t=>{
  const {f,forward,finished}=await interruptedClose(t,"before upload");
  forward();
  await Promise.all([f.worker().recover(),f.worker().recover()]);
  assert.equal(f.bee.wire.length,2);
  await f.worker().recover();
  assert.equal(f.bee.wire.length,2);
  await finished();
});

test("paid grace recovery: each resend waits again and repeats the original request exactly",async t=>{
  const {f,forward,pending,finished}=await interruptedClose(t,"dropped upload");
  f.bee.control.soc=async()=>{throw new TypeError("fixture dropped before acceptance");};
  forward();
  await f.worker().recover();
  assert.equal(f.bee.wire.length,3);
  assert.equal(await pending(),true);
  f.bee.control.soc=async(_signal,commit)=>commit();
  await f.worker().recover();
  assert.equal(f.bee.wire.length,3,"the resend did not renew the delay");
  forward();
  await f.worker().recover();
  assert.equal(f.bee.wire.length,4);
  assert.ok(f.bee.wire.slice(1).every(request=>request===f.bee.wire[1]),"a resend changed the original request");
  await finished();
});

test("paid grace recovery: an intent saved by the deployed release waits a full delay before its first resend",async t=>{
  const {f,forward,finished}=await interruptedClose(t,"before upload");
  await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_remove(broadcast_json,'$.recovery.intent.sentAtMs') "+
    "WHERE community_id=? AND broadcast_id=?").bind(...f.scope).run();
  forward();
  await f.worker().recover();
  assert.equal(f.bee.wire.length,1);
  forward();
  await f.worker().recover();
  assert.equal(f.bee.wire.length,2);
  await finished();
});

test("paid grace recovery: resends wait longer each time, then stop at the cap",async t=>{
  const {f,forward,pending,intent,saved}=await interruptedClose(t,"dropped upload");
  f.bee.control.soc=async()=>{throw new TypeError("fixture dropped before acceptance");};
  let sent=2;
  for(const [i,wait] of [30_000,30_000,60_000,120_000,240_000].entries()){
    forward(wait-8_000);
    await f.worker().recover();
    assert.equal(f.bee.wire.length,sent,"resend "+(i+1)+" left early");
    forward(9_000);
    await f.worker().recover();
    assert.equal(f.bee.wire.length,++sent,"resend "+(i+1)+" was not sent");
    assert.equal((await intent())?.resends,i+1);
  }
  // The last resend gets the longest wait before recovery gives up on it.
  forward(472_000);
  await f.worker().recover();
  assert.equal((await intent())?.stoppedAtMs,undefined);
  forward(9_000);
  await f.worker().recover();
  const stopped=await intent();
  assert.ok(stopped?.stoppedAtMs);
  assert.deepEqual([stopped.index,stopped.hash,stopped.resends],[saved.index,saved.hash,5]);
  const {revision}=await f.state(), reads=f.bee.control.exactReads;
  // The feed is still read, at most every ten minutes, by one worker at a time.
  forward(590_000);
  await f.worker().recover();
  assert.equal(f.bee.control.exactReads,reads,"a stopped close was read too soon");
  assert.equal((await f.state()).revision,revision);
  forward(11_000);
  await Promise.all([f.worker().recover(),f.worker().recover()]);
  assert.equal(f.bee.control.exactReads,reads+1);
  await f.worker().recover();
  assert.equal(f.bee.control.exactReads,reads+1,"a read did not renew the delay");
  assert.equal(f.bee.wire.length,7);
  assert.ok(f.bee.wire.slice(1).every(request=>request===f.bee.wire[1]),"a resend changed the original request");
  assert.equal(await pending(),true,"a missing close was reported as a finished replay");
  assert.equal(f.bee.feeds.length,1);
});

// Every send is lost until recovery stops sending. land() then lets Bee accept
// the last resend, long after its caller gave up on it.
async function stoppedClose(t:TestContext) {
  const close=await interruptedClose(t,"dropped upload"), {f,forward,intent}=close;
  let last:(()=>Promise<Response>)|undefined;
  f.bee.control.soc=async(_signal,commit)=>{last=commit;throw new TypeError("fixture dropped before acceptance");};
  for(const wait of [31_000,31_000,61_000,121_000,241_000,481_000]){
    forward(wait);
    await f.worker().recover();
  }
  assert.ok((await intent())?.stoppedAtMs);
  assert.equal(f.bee.wire.length,7);
  return {...close,land:async()=>{assert.ok(last);await last();}};
}

test("paid grace recovery: a last resend that lands after sending stopped is still confirmed",async t=>{
  const {f,forward,pending,finished,land}=await stoppedClose(t);
  const reads=f.bee.control.exactReads;
  // An unreadable node is not proof of anything and must not end the reads.
  f.bee.control.beforeChunk=async()=>Response.json({message:"unavailable"},{status:503});
  for(let hour=0;hour<3;hour++){
    forward(3_600_000);
    await f.worker().recover();
  }
  f.bee.control.beforeChunk=async()=>{};
  assert.equal(f.bee.control.exactReads,reads+3);
  await land();
  await f.worker().recover();
  assert.equal(await pending(),true,"the close was read before its next turn");
  forward(601_000);
  await f.worker().recover();
  await finished();
  assert.equal(f.bee.wire.length,7,"a stopped close was sent again");
});

// The upgrade check reads the installed database from disk. Give it this
// broadcast's own rows, not a hand-written copy of them.
async function upgradeCheck(t:TestContext, f:Fixture) {
  const {mkdtemp,mkdir,readFile,realpath,rm,writeFile}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const {DatabaseSync}=await import("node:sqlite");
  const {requireSettledPaidLive}=await import("../deploy/linux/web2-live-paid-state.ts");
  const dir=await realpath(await mkdtemp(join(tmpdir(),"paid-replay-upgrade-")));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const database=join(dir,"database"), feedKeyFile=join(dir,"feed");
  await mkdir(database,{mode:0o700});
  await writeFile(feedKeyFile,sha(bytes("public test fixture only")),{mode:0o600});
  const db=new DatabaseSync(join(database,"application.sqlite"));
  try {
    for(const table of ["native_application_original","_pirate_linux_migrations","_pirate_web2_schema"])
      db.exec("CREATE TABLE "+table+"(id INTEGER)");
    for(const table of ["live_broadcasts","live_swarm_publications","live_swarm_publication_events"]){
      const schema=await f.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").bind(table).first<{sql:string}>();
      db.exec(schema!.sql);
      for(const row of (await f.db.prepare("SELECT * FROM "+table).all<Record<string,string|number|null>>()).results)
        db.prepare("INSERT INTO "+table+"("+Object.keys(row).join(",")+") VALUES("+
          Object.keys(row).map(()=>"?").join(",")+")").run(...Object.values(row));
    }
    // This fixture buys through a synthetic receipt, so its ledger is empty.
    db.exec(await readFile(new URL("../apps/community-wizard/infra/migrations/0031_live_paid_orders.sql",import.meta.url),"utf8"));
  } finally { db.close(); }
  const policy={
    live:{schema:"pirate.web2-live-policy/1",enabled:true,hostWallet,paidOwner:owner,swarmNodeUrl:origin,
      swarmGatewayUrl:origin,feedKeyFile,gnosisRpcUrls:["https://left.invalid","https://right.invalid"]},
    target:{maintenanceDirectory:dir}, graph:{stateRoots:{database},durableScope:"scope"},
  } as unknown as Parameters<typeof requireSettledPaidLive>[0];
  await requireSettledPaidLive(policy,Date.now());
}

test("paid grace recovery: a stopped replay is lost at its deadline and frees upgrades and stored files",async t=>{
  const {cleanupExpiredLiveReplayMedia}=await import("../services/community-live-retention.ts");
  const {f,forward,land}=await stoppedClose(t);
  const {replayUntilMs}=(await f.state()).current;
  const stored=async()=>(await f.media.list({prefix:"live/"+f.scope[0]+"/broadcast/"+f.scope[1]+"/"})).objects
    .filter(object=>/\/(media|swarm-version)\//.test(object.key)).length;
  const clean=()=>cleanupExpiredLiveReplayMedia(f.db,f.media,f.scope[0]);
  const logged:string[]=[];
  t.mock.method(console,"error",(line:unknown)=>{logged.push(String(line));});
  const lost=()=>logged.filter(line=>line.includes("live_replay_lost"));
  forward(replayUntilMs-Date.now()-60_000);
  await f.worker().recover();
  assert.equal((await f.state()).current.replayPending,true,"the replay was given up before its deadline");
  await assert.rejects(upgradeCheck(t,f),(error:Error)=>error.message.startsWith("web2_live_paid_replay_unsettled:") &&
    error.message.includes(new Date(replayUntilMs).toISOString()));
  assert.equal((await clean()).broadcastsCleaned,0);
  const files=await stored();
  assert.ok(files>0);
  // The deadline needs no answer from Bee, and two workers settle it once.
  const reads=f.bee.control.exactReads;
  forward(61_000);
  await Promise.all([f.worker().recover(),f.worker().recover()]);
  const {current,admission}=await f.state(), row=current as unknown as {recovery?:{intent?:ClosingIntent};replayLostAtMs?:number};
  assert.equal(admission,"ended");
  assert.equal(current.replayPending,undefined);
  assert.equal(row.recovery?.intent?.resends,5,"the evidence of the lost close was removed");
  assert.ok(row.replayLostAtMs!>=replayUntilMs);
  assert.equal(f.bee.control.exactReads,reads);
  assert.deepEqual(lost().map(line=>JSON.parse(line).broadcastId),[f.scope[1]]);
  await upgradeCheck(t,f);
  assert.equal((await clean()).broadcastsCleaned,1);
  assert.equal(await stored(),0);
  // Lost is final, even if the close appears afterwards.
  await land();
  forward(3_600_000);
  const {revision}=await f.state();
  await f.worker().recover();
  assert.equal((await f.state()).revision,revision);
  assert.equal(f.bee.wire.length,7);
});

test("paid grace recovery: the cap never gives up on a close the feed already shows",async t=>{
  const {f,forward,pending,intent,finished}=await interruptedClose(t,"after upload");
  await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.recovery.intent.resends',5) "+
    "WHERE community_id=? AND broadcast_id=?").bind(...f.scope).run();
  forward();
  await f.worker().recover();
  assert.equal((await intent())?.stoppedAtMs,undefined);
  assert.equal(await pending(),true);
  f.bee.control.hideChunks=false;
  await f.worker().recover();
  assert.equal(f.bee.wire.length,2);
  await finished();
});

// These replays never reach the resend cap, so nothing ever stops them.
for (const stuck of ["a newer skipped playlist holds a feed slot","every read fails","other bytes hold the saved slot"] as const) {
  test("paid replay deadline: a replay that never stopped is lost when "+stuck,async t=>{
    const {cleanupExpiredLiveReplayMedia}=await import("../services/community-live-retention.ts");
    let f:Fixture, forward:(ms:number)=>unknown;
    if(stuck==="a newer skipped playlist holds a feed slot"){
      ({f,forward}=await lostHandoff(t));
      await f.interrupt(41_000);
      await f.worker().recover();
      // Older releases skipped this row when the grace period ended. This one keeps it to settle the write.
      assert.equal((await snapshots(f)).at(-1)!.status,"uploading");
      await f.db.prepare("UPDATE live_swarm_publication_events SET status='skipped',error='live_grace_expired' "+
        "WHERE community_id=? AND broadcast_id=? AND status='uploading' AND kind='playlist'").bind(...f.scope).run();
      const newest=(await snapshots(f)).at(-1)!;
      assert.deepEqual([newest.status,newest.feedIndex],["skipped",index(1)]);
    } else {
      ({f,forward}=await interruptedClose(t,"before upload"));
      if(stuck==="every read fails")
        f.bee.control.beforeChunk=async()=>Response.json({message:"unavailable"},{status:503});
      else await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.recovery.intent.index',?) "+
        "WHERE community_id=? AND broadcast_id=?").bind(index(0),...f.scope).run();
    }
    const sent=f.bee.wire.length, {replayUntilMs}=(await f.state()).current;
    const clean=()=>cleanupExpiredLiveReplayMedia(f.db,f.media,f.scope[0]);
    await forward(replayUntilMs-Date.now()-60_000);
    await f.worker().recover();
    const before=(await f.state()).current as unknown as {replayPending?:boolean;recovery?:{intent?:ClosingIntent}};
    assert.equal(before.replayPending,true);
    assert.equal(before.recovery?.intent?.stoppedAtMs,undefined);
    await assert.rejects(upgradeCheck(t,f),/^Error: web2_live_paid_replay_unsettled: replay pending until /);
    assert.equal((await clean()).broadcastsCleaned,0);
    await forward(61_000);
    await f.worker().recover();
    const {current}=await f.state();
    assert.equal(current.replayPending,undefined,"an expired replay is still pending");
    assert.ok((current as unknown as {replayLostAtMs?:number}).replayLostAtMs!>=replayUntilMs);
    await upgradeCheck(t,f);
    assert.equal((await clean()).broadcastsCleaned,1);
    assert.equal(f.bee.wire.length,sent);
  });
}

test("paid replay deadline: malformed times permit neither sending nor settlement",async t=>{
  const {f,forward,pending}=await interruptedClose(t,"before upload");
  forward();
  for(const value of [null,0,-1,0.5,true,false,"1",9e15]){
    await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.replayUntilMs',json(?)) "+
      "WHERE community_id=? AND broadcast_id=?").bind(JSON.stringify(value),...f.scope).run();
    await assert.rejects(f.worker().recover(),errorCode("live_replay_deadline_invalid"));
    assert.equal(await pending(),true);
    assert.equal(f.bee.wire.length,1);
  }
});

test("paid replay deadline: an invalid deadline does not block a later recording",async t=>{
  const {f,forward,pending}=await interruptedClose(t,"before upload");
  const second=await secondBroadcast(f);
  await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_remove(broadcast_json,'$.replayUntilMs') "+
    "WHERE community_id=? AND broadcast_id=?").bind(...f.scope).run();
  forward();
  await assert.rejects(f.worker().recover(),errorCode("live_replay_deadline_invalid"));
  await second.finished();
  assert.equal(await pending(),true);
});

test("paid replay deadline: a stale recovery cannot finalize the publication after a competing revision",async t=>{
  const {f,forward,pending,finished}=await interruptedClose(t,"before upload");
  let changed=false;
  f.bee.control.beforeFeedAck=async()=>{
    await f.db.prepare("UPDATE live_broadcasts SET revision=revision+1 WHERE community_id=? AND broadcast_id=?")
      .bind(...f.scope).run();
    changed=true;
  };
  forward();
  await f.worker().recover();
  assert.equal(changed,true);
  assert.equal(await pending(),true);
  const row=await f.db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?")
    .bind(...f.scope).first<{final_sequence:number|null}>();
  assert.equal(row?.final_sequence,null);
  await f.worker().recover();
  await finished();
  assert.equal(f.bee.wire.length,2);
});

// The deadline can pass between the checks and the send of one recovery turn.
for (const send of ["first send","resend"] as const) {
  test("paid replay deadline: a "+send+" is not made once the deadline has passed",async t=>{
    let f:Fixture;
    const late={elapsed:0};
    if(send==="resend"){
      const close=await interruptedClose(t,"before upload");
      f=close.f;
      close.forward();
    } else {
      f=await start(t);
      await f.put("init.m4s");
      await f.put(segment(1));
      await f.play(1);
      await f.drain();
      await f.interrupt(41_000);
    }
    const clock=Date.now;
    t.mock.method(Date,"now",()=>clock()+late.elapsed);
    await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.replayUntilMs',?) "+
      "WHERE community_id=? AND broadcast_id=?").bind(Date.now()+30_000,...f.scope).run();
    f.bee.control.beforeFeed=async()=>{late.elapsed=31_000;};
    await f.worker().recover();
    assert.equal(late.elapsed,31_000,"recovery never reached the feed");
    assert.equal(f.bee.wire.length,1,"a close was sent after its deadline");
    await f.worker().recover();
    assert.equal((await f.state()).current.replayPending,undefined);
    assert.equal(f.bee.wire.length,1);
  });
}

// A second ended broadcast with its own topic and confirmed recording. Its
// later update time puts it behind the first broadcast in the recovery scan.
async function secondBroadcast(f:Fixture) {
  const {Bee,FeedIndex,PrivateKey,Topic}=await import("@ethersphere/bee-js");
  const {paidWriterRecord}=await import("../services/community-live-writer.ts");
  const id=crypto.randomUUID(), setupId=crypto.randomUUID(), [community,first]=f.scope;
  const {current}=await f.state();
  const claim=current.paidAdmission as unknown as Parameters<typeof paidWriterRecord>[3] & {writer:{batchId:string}};
  const writer=paidWriterRecord({communityId:community,setupId,accountId:current.accountId!,hostWallet},owner,claim.writer.batchId,claim);
  const recording=(await snapshots(f)).at(-1)!;
  const topic=sha(bytes("pirate-live/"+community+"/"+id)), now=Date.now();
  const ended={...current,id,setupId,postId:word(id),state:"ended",endReason:"grace_expired",endedAtMs:now,
    paidAdmission:{...claim,writer},replayPending:true,recovery:{source:recording.sequence,closing:recording.sequence+1}};
  const copy=async(table:string,change:Record<string,unknown>)=>{
    const rows=await f.db.prepare("SELECT * FROM "+table+" WHERE community_id=? AND broadcast_id=?")
      .bind(community,first).all<Record<string,unknown>>();
    for(const row of rows.results){
      const next:Record<string,unknown>={...row,...change};
      await f.db.prepare("INSERT INTO "+table+"("+Object.keys(next).join(",")+") VALUES("+
        Object.keys(next).map(()=>"?").join(",")+")").bind(...Object.values(next)).run();
    }
  };
  await copy("live_broadcasts",{broadcast_id:id,setup_id:setupId,post_id:word(id),slug:id,admission_state:"ended",
    broadcast_json:JSON.stringify(ended),updated_at_ms:now+3_600_000});
  await copy("live_swarm_publications",{broadcast_id:id,feed_topic:topic,next_sequence:recording.sequence+2,
    lease_owner:null,lease_expires_at_ms:0});
  await copy("live_swarm_publication_events",{broadcast_id:id});
  const key=(broadcast:string)=>"live/"+community+"/broadcast/"+broadcast+"/swarm-version/"+
    String(recording.sequence).padStart(8,"0")+"/live.m3u8";
  await f.media.put(key(id),await (await f.media.get(key(first)))!.arrayBuffer());
  await new Bee(origin).feed.makeWriter(new Topic(topic),new PrivateKey(sha(bytes("public test fixture only"))))
    .uploadPayload(batch.slice(2),render(manifest(1)),{index:FeedIndex.fromBigInt(0n)});
  const view={...f.view,id,setupId,postId:word(id)};
  const pending=async()=>{
    const row=await f.db.prepare("SELECT broadcast_json AS json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?")
      .bind(community,id).first<{json:string}>();
    return (JSON.parse(row!.json) as LiveBroadcastView).replayPending;
  };
  const finished=async()=>{
    assert.equal(await pending(),undefined,"the second broadcast was starved");
    assert.deepEqual(await f.worker().readPlaylist(view),bytes(render(manifest(1,true))));
  };
  return {pending,finished};
}
async function finishesWithin(work:Promise<unknown>, ms:number, message:string) {
  const stop=new AbortController();
  try {
    await Promise.race([work,pause(ms,undefined,{signal:stop.signal}).then(()=>assert.fail(message))]);
  } finally { stop.abort(); }
}

// The hung call ignores cancellation, so only the service's own limit ends it.
for (const call of ["feed lookup","upload","exact readback"] as const) {
  test("paid recovery limits: a hung "+call+" times out and the next broadcast still recovers",async t=>{
    const now=Date.now, clock={elapsed:0};
    t.mock.method(Date,"now",()=>now()+clock.elapsed);
    const f=await start(t);
    await f.put("init.m4s");
    await f.put(segment(1));
    await f.play(1);
    await f.drain();
    await f.interrupt(41_000);
    const second=await secondBroadcast(f);
    const {control}=f.bee, before=f.bee.wire.length;
    let hung=0, signal:AbortSignal|undefined;
    const never=()=>{hung++;return new Promise<never>(()=>{});};
    if(call==="feed lookup") control.beforeFeed=async()=>{if(!hung) await never();};
    if(call==="exact readback") control.beforeChunk=async()=>{if(!hung) await never();};
    if(call==="upload") control.soc=async(current,commit)=>{
      if(hung) return commit();
      signal=current;
      return never();
    };
    await finishesWithin(f.worker().recover(),45_000,"a hung "+call+" blocked recovery");
    assert.equal(hung,1);
    if(call==="upload") assert.equal(signal?.aborted,true,"the hung request was not cancelled");
    await second.finished();
    assert.equal((await f.state()).current.replayPending,true);
    const leases=await f.db.prepare("SELECT COUNT(*) AS n FROM live_swarm_publications WHERE lease_owner IS NOT NULL").first<{n:number}>();
    assert.equal(leases?.n,0);
    // The timed-out call left nothing behind that stops a later recovery.
    clock.elapsed+=31_000;
    await finishesWithin(f.worker().recover(),45_000,"the first broadcast stayed blocked");
    assert.equal((await f.state()).current.replayPending,undefined);
    assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(1,true))));
    assert.equal(f.bee.wire.length-before,call==="upload"?3:2,"a close was sent the wrong number of times");
    assert.equal(f.bee.feeds.length,4,"a close was published twice");
  });
}

test("paid recovery limits: a live broadcast stuck on media does not hold back the next one",async t=>{
  const now=Date.now, clock={elapsed:0};
  t.mock.method(Date,"now",()=>now()+clock.elapsed);
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  const second=await secondBroadcast(f);
  f.bee.control.beforeFile=async reference=>{if(reference===digest(2)) throw new Error("fixture_file_lost");};
  await f.put(segment(2));
  await f.play(2);
  await f.drain();
  clock.elapsed+=5_000;
  await f.interrupt(0);
  const stuck=latch();
  let waiting=0;
  f.bee.control.beforeFile=async reference=>{if(reference===digest(2)){waiting++;await stuck.promise;}};
  let done=false;
  const recovery=f.recoverScheduled().finally(()=>{done=true;});
  try {
    await finishesWithin((async()=>{while(await second.pending()) await pause(100);})(),45_000,"the live broadcast blocked recovery");
    assert.equal(waiting,1);
    assert.equal(done,false,"recovery left the stuck broadcast unfinished");
    await second.finished();
  } finally { stuck.release(); }
  await recovery;
  // The slow broadcast keeps its own turn and still completes.
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(2))));
  assert.ok((await f.journal()).every(row=>row.status==="confirmed"));
});

test("hiding a replay during replayPending lets recovery, expiry and upgrade check finish normally",async t=>{
  const {cleanupExpiredLiveReplayMedia}=await import("../services/community-live-retention.ts");
  const {f,forward}=await interruptedClose(t,"before upload");
  const {replayUntilMs}=(await f.state()).current;
  assert.equal((await f.state()).current.replayPending,true);
  await assert.rejects(upgradeCheck(t,f),/^Error: web2_live_paid_replay_unsettled: replay pending until /);

  // Hide the replay while replayPending is true (setting only hiddenAtMs, as POST /api/operator/live/:postId/hide does).
  const hiddenAtMs=Date.now();
  await f.db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hiddenAtMs',?) WHERE community_id=? AND broadcast_id=?",
  ).bind(hiddenAtMs,...f.scope).run();

  // Recovery finishes the replay normally while preserving hiddenAtMs and replayUntilMs.
  await forward();
  await f.worker().recover();
  const afterRecovery=(await f.state()).current as unknown as {replayPending?:boolean;hiddenAtMs?:number;replayUntilMs:number};
  assert.equal(afterRecovery.replayPending,undefined,"recovery must finish a hidden pending replay");
  assert.equal(afterRecovery.hiddenAtMs,hiddenAtMs);
  assert.equal(afterRecovery.replayUntilMs,replayUntilMs);

  // Upgrade check of unfinished Lives finds nothing open.
  await upgradeCheck(t,f);

  // Expiry cleanup leaves it alone before replayUntilMs and settles it at its ordinary time.
  const clean=()=>cleanupExpiredLiveReplayMedia(f.db,f.media,f.scope[0]);
  assert.equal((await clean()).broadcastsCleaned,0);
  await forward(replayUntilMs-Date.now()+1_000);
  assert.equal((await clean()).broadcastsCleaned,1);
  await upgradeCheck(t,f);
});

test("paid media attempts: waiting place in a running live slice spends zero attempts and releases lease without backoff",async t=>{
  const { createSwarmLiveTransport } = await import("../services/community-live-swarm.ts");
  const f=await start(t);
  const clock=leaseClock(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  f.bee.control.beforeFile=async key=>{if(key===digest(2)) throw new Error("fixture_seed_unconfirmed");};
  await f.put(segment(2));
  await f.drain();
  await f.interrupt(0);
  f.bee.control.beforeFile=async()=>{};
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='pending',attempts=23,reference=NULL,error=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path=?").bind(...f.scope,segment(2)).run();
  const before=f.bee.started.filter(k=>k===digest(2)).length;
  let slow=true, agedAt=0;
  const slowMedia=new Proxy(f.media,{
    get(target,prop){
      if(prop==="get") return async (...args:Parameters<R2Bucket["get"]>)=>{
        if(slow && String(args[0]).endsWith("/"+segment(2))){
          clock.age(10_500);
          agedAt=performance.now();
        }
        return target.get(...args);
      };
      const value=Reflect.get(target,prop);
      return typeof value==="function" ? value.bind(target) : value;
    },
  });
  const jobs:Promise<unknown>[]=[];
  const sliced=createSwarmLiveTransport(f.db,slowMedia,f.config,{
    recoverOnStart:false,waitUntil(p){jobs.push(p);},
  });
  t.after(()=>sliced.close());
  await sliced.accept({
    broadcast:(await f.state()).current,captureId:f.capture,orderedCapture:true,
    path:segment(2),bytes:bytes(segment(2)),contentType:"video/mp4",
    segmentTiming:"2,"+time(2),captureCompletedAtMs:Date.now(),
  });
  await Promise.all(jobs);
  assert.ok(agedAt>0 && performance.now()-agedAt<220,"past-intake waiting place must return cleanly without settleWorker backoff");
  assert.equal((await leaseState(f)).owner,null);
  assert.equal(f.bee.started.filter(k=>k===digest(2)).length,before,"Bee must not be called past intake");
  const afterSlice=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.deepEqual([afterSlice.status,afterSlice.attempts],["pending",23]);

  // Once the waiting place clears, the next paid slice confirms at attempt 24.
  slow=false;
  const okTurn=f.installed();
  await f.put(segment(2),segment(2),okTurn.writer);
  await Promise.all(okTurn.jobs);
  const done=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(done.status,"confirmed");
  assert.equal(done.attempts,24);
});

test("paid media attempts: scheduled recovery keeps 202dbf89c counting at tick edge (uploading 3) and on late R2 failure (attempt 24 closes)",async t=>{
  const { createSwarmLiveTransport } = await import("../services/community-live-swarm.ts");
  const f=await start(t);
  const clock=leaseClock(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  f.bee.control.beforeFile=async key=>{if(key===digest(2)) throw new Error("fixture_seed_unconfirmed");};
  await f.put(segment(2));
  await f.drain();
  f.bee.control.beforeFile=async()=>{};
  await f.interrupt(41_000);
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='pending',attempts=2,reference=NULL,error=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path=?").bind(...f.scope,segment(2)).run();
  const before=f.bee.started.filter(k=>k===digest(2)).length;
  let mode:"edge"|"lateFail"|null="edge";
  const slowMedia=new Proxy(f.media,{
    get(target,prop){
      if(prop==="get") return async (...args:Parameters<R2Bucket["get"]>)=>{
        if(String(args[0]).endsWith("/"+segment(2))){
          if(mode==="edge"){
            clock.age(11_500);
          } else if(mode==="lateFail"){
            clock.age(11_500);
            throw new Error("fixture_r2_late_failure");
          }
        }
        return target.get(...args);
      };
      const value=Reflect.get(target,prop);
      return typeof value==="function" ? value.bind(target) : value;
    },
  });
  const tickEdge=createSwarmLiveTransport(f.db,slowMedia,f.config,{
    recoverOnStart:false,releaseRecoveredLease:true,scheduledPrivate:{deadlineMs:Date.now()+15_000},
  });
  try { await tickEdge.recover(); } finally { tickEdge.close(); }
  assert.equal(f.bee.started.filter(k=>k===digest(2)).length,before,"scheduled tick edge must not call Bee past slice.stop");
  const atEdge=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.deepEqual([atEdge.status,atEdge.attempts],["uploading",3],"scheduled recovery must leave uploading 3 as in 202dbf89c");

  // Pending 23 with storage failing after 11.5 s must spend attempt 24 and close the playable prefix.
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='pending',attempts=23,reference=NULL,error=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path=?").bind(...f.scope,segment(2)).run();
  clock.age(60_000);
  mode="lateFail";
  const lateFail=createSwarmLiveTransport(f.db,slowMedia,f.config,{
    recoverOnStart:false,releaseRecoveredLease:true,scheduledPrivate:{deadlineMs:Date.now()+15_000},
  });
  try { await lateFail.recover(); } finally { lateFail.close(); }
  const afterLate=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(afterLate.status,"failed");
  assert.equal(afterLate.attempts,24,"late R2 failure at pending 23 must spend attempt 24 in scheduled recovery");
  assert.equal((await f.state()).current.replayPending,undefined,"spending attempt 24 must close the playable prefix");
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(1,true))));
});

test("paid media attempts: ordinary closing (storeLastMedia) keeps 202dbf89c three tries when restarting uploading 2",async t=>{
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  f.bee.control.beforeFile=async key=>{if(key===digest(2)) throw new Error("fixture_seed_unconfirmed");};
  await f.put(segment(2));
  await f.drain();
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='uploading',attempts=2,reference=NULL,error=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path=?").bind(...f.scope,segment(2)).run();
  await f.interrupt(41_000);
  let calls=0;
  f.bee.control.beforeFile=async key=>{
    if(key===digest(2) && ++calls<=2) return Response.json({message:"transient 503"},{status:503});
  };
  await f.recoverScheduled();
  assert.equal(calls,3,"ordinary closing restarting uploading 2 must get all three tries as in 202dbf89c");
  const done=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(done.status,"confirmed");
  assert.equal(done.attempts,3);
  assert.equal((await f.state()).current.replayPending,undefined);
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(2,true))));
});

for(const seeded of [2,3,24] as const){
  test("paid media attempts: restart at attempts="+seeded+" keeps the exact interrupted attempt in a running live slice",async t=>{
    const f=await start(t);
    await f.put("init.m4s");
    await f.put(segment(1));
    await f.play(1);
    await f.drain();
    f.bee.control.beforeFile=async key=>{if(key===digest(2)) throw new Error("fixture_seed");};
    await f.put(segment(2));
    await f.drain();
    await f.interrupt(0);
    await f.db.prepare("UPDATE live_swarm_publication_events SET status='uploading',attempts=?,reference=NULL,error=NULL "+
      "WHERE community_id=? AND broadcast_id=? AND path=?").bind(seeded,...f.scope,segment(2)).run();
    let observedAttempt=0;
    f.bee.control.beforeFile=async key=>{
      if(key===digest(2)) observedAttempt=(await f.journal()).find(r=>r.path===segment(2))!.attempts;
    };
    const turn=f.installed();
    await f.put(segment(2),segment(2),turn.writer);
    await Promise.all(turn.jobs);
    const done=(await f.journal()).find(r=>r.path===segment(2))!;
    assert.equal(observedAttempt,seeded,"restart in a paid live slice must rerun attempt "+seeded+" without burning or rewinding earlier attempts");
    assert.equal(done.status,"confirmed");
    assert.equal(done.attempts,seeded);
  });
}

test("paid media attempts: HTTP 429 busy node spends zero attempts in a running live slice",async t=>{
  const now=Date.now, clock={elapsed:0};
  t.mock.method(Date,"now",()=>now()+clock.elapsed);
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  await f.interrupt(0);
  let busyCount=0;
  f.bee.control.beforeFile=async key=>{
    if(key===digest(2) && busyCount<30){
      busyCount++;
      return Response.json({message:"writer pool full"},{status:429});
    }
  };
  const first=f.installed();
  await f.put(segment(2),segment(2),first.writer);
  await f.put("live.m3u8",manifest(2),first.writer);
  await Promise.all(first.jobs);
  for(let i=0;i<12 && busyCount<30;i++){
    clock.elapsed+=3_000;
    await f.interrupt(0);
    const turn=f.installed();
    await f.put("live.m3u8",manifest(2),turn.writer);
    await Promise.all(turn.jobs);
  }
  assert.equal(busyCount,30,"expected 30 busy 429 replies (> MEDIA_ATTEMPT_LIMIT=24)");
  const during=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(during.attempts,0,"busy 429 replies must spend zero attempts in a running live slice");
  clock.elapsed+=3_000;
  await f.interrupt(0);
  const finish=f.installed();
  await f.put("live.m3u8",manifest(2),finish.writer);
  await Promise.all(finish.jobs);
  const done=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(done.status,"confirmed");
  assert.equal(done.attempts,1);
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(2))));
});

test("paid media attempts: restart at attempts=24 followed by HTTP 429 restores attempts=23 in a running live slice",async t=>{
  const now=Date.now, clock={elapsed:0};
  t.mock.method(Date,"now",()=>now()+clock.elapsed);
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  f.bee.control.beforeFile=async key=>{if(key===digest(2)) throw new Error("fixture_seed");};
  await f.put(segment(2));
  await f.play(2);
  await f.drain();
  await f.interrupt(0);
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='uploading',attempts=24,reference=NULL,error=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path=?").bind(...f.scope,segment(2)).run();
  let busy=true;
  f.bee.control.beforeFile=async key=>{
    if(key===digest(2) && busy) return Response.json({message:"writer pool full"},{status:429});
  };
  const busyTurn=f.installed();
  await f.put("live.m3u8",manifest(2),busyTurn.writer);
  await Promise.all(busyTurn.jobs);
  const afterBusy=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(afterBusy.status,"failed");
  assert.equal(afterBusy.attempts,23,"429 after restart at 24 must restore attempts=23 so reopenMedia reopens it");
  assert.match(afterBusy.error ?? "",/ \[retry_after=\d+\]$/);
  busy=false;
  clock.elapsed+=3_000;
  const okTurn=f.installed();
  await f.put("live.m3u8",manifest(2),okTurn.writer);
  await Promise.all(okTurn.jobs);
  const done=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(done.status,"confirmed");
  assert.equal(done.attempts,24);
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(2))));
});

test("paid media attempts: mixed 429 and 503 in a running live slice stay within 3 tries and do not extend lease holding",async t=>{
  const f=await start(t);
  const clock=leaseClock(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  await f.interrupt(0);

  // Mix 1: [429, 503, 429] must stop after 3 total tries, count only the 503, and release the lease.
  const firstStatuses=[429,503,429,503,429];
  let calls=0;
  f.bee.control.beforeFile=async key=>{
    if(key!==digest(2)) return;
    const status=firstStatuses[calls++] ?? 503;
    return Response.json({message:"status_"+status},{status});
  };
  const turn1=f.installed();
  await f.put(segment(2),segment(2),turn1.writer);
  await f.put("live.m3u8",manifest(2),turn1.writer);
  await Promise.all(turn1.jobs);
  assert.equal(calls,3,"mixed 429/503 must stop at 3 total tries in one turn");
  assert.equal((await leaseState(f)).owner,null);
  const afterMix1=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(afterMix1.status,"failed");
  assert.equal(afterMix1.attempts,1,"only the 503 in [429,503,429] should count");
  assert.match(afterMix1.error ?? "",/ \[retry_after=\d+\]$/);

  // Mix 2: [429, 503, 503] starting from attempts=1 counts 2 more (attempts=3) and stops at 3 total tries.
  clock.age(3_000);
  await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) "+
    "WHERE community_id=? AND broadcast_id=?").bind(Date.now(),...f.scope).run();
  const secondStatuses=[429,503,503,503];
  calls=0;
  f.bee.control.beforeFile=async key=>{
    if(key!==digest(2)) return;
    const status=secondStatuses[calls++] ?? 503;
    return Response.json({message:"status_"+status},{status});
  };
  const turn2=f.installed();
  await f.put("live.m3u8",manifest(2),turn2.writer);
  await Promise.all(turn2.jobs);
  assert.equal(calls,3,"mixed [429,503,503] must stop at 3 total tries");
  assert.equal((await leaseState(f)).owner,null);
  const afterMix2=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(afterMix2.status,"failed");
  assert.equal(afterMix2.attempts,3);
  assert.match(afterMix2.error ?? "",/ \[retry_after=\d+\]$/);

  // Past slice.stop, a 429 reply returns immediately without backoff sleep or another R2/Bee cycle.
  clock.age(3_000);
  await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) "+
    "WHERE community_id=? AND broadcast_id=?").bind(Date.now(),...f.scope).run();
  calls=0;
  let agedAt=0;
  const delaysAfterStop:number[]=[];
  const realSetTimeout=globalThis.setTimeout;
  const timerSpy=t.mock.method(globalThis,"setTimeout",((fn:(...args:unknown[])=>void,ms?:number,...rest:unknown[])=>{
    if(agedAt>0 && typeof ms==="number") delaysAfterStop.push(ms);
    return realSetTimeout(fn,ms,...rest);
  }) as typeof setTimeout);
  f.bee.control.beforeFile=async key=>{
    if(key!==digest(2)) return;
    calls++;
    clock.age(10_500);
    agedAt=performance.now();
    return Response.json({message:"busy past intake"},{status:429});
  };
  const turn3=f.installed();
  await f.put("live.m3u8",manifest(2),turn3.writer);
  await Promise.all(turn3.jobs);
  timerSpy.mock.restore();
  assert.equal(calls,1,"429 past slice.stop must not sleep or retry again in the same slice");
  assert.ok(agedAt>0 && !delaysAfterStop.some(ms=>ms>=200),"429 past slice.stop must release lease without backoff: "+delaysAfterStop.join(","));
  assert.equal((await leaseState(f)).owner,null);
  const afterPastStop=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.deepEqual([afterPastStop.status,afterPastStop.attempts],["pending",3]);

  // Once healthy, the next paid slice confirms cleanly.
  f.bee.control.beforeFile=async()=>{};
  await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) "+
    "WHERE community_id=? AND broadcast_id=?").bind(Date.now(),...f.scope).run();
  const okTurn=f.installed();
  await f.put("live.m3u8",manifest(2),okTurn.writer);
  await Promise.all(okTurn.jobs);
  const done=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(done.status,"confirmed");
  assert.equal(done.attempts,4);
});

test("paid media attempts: scheduled recovery counts HTTP 429 so playable prefix closes in 24 attempts",async t=>{
  const { createSwarmLiveTransport } = await import("../services/community-live-swarm.ts");
  const now=Date.now, clock={elapsed:0};
  t.mock.method(Date,"now",()=>now()+clock.elapsed);
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  let busyCalls=0;
  f.bee.control.beforeFile=async key=>{
    if(key===digest(2)){
      busyCalls++;
      return Response.json({message:"always busy"},{status:429});
    }
  };
  await f.put(segment(2));
  await f.drain();
  await f.interrupt(41_000);
  const tick=async()=>{
    const sched=createSwarmLiveTransport(f.db,f.media,f.config,{
      recoverOnStart:false,releaseRecoveredLease:true,scheduledPrivate:{deadlineMs:Date.now()+15_000},
    });
    try { await sched.recover(); } finally { sched.close(); }
  };
  busyCalls=0;
  for(let i=0;i<10;i++){
    await tick();
    if((await f.state()).current.replayPending===undefined) break;
    clock.elapsed+=60_000;
  }
  assert.equal((await f.state()).admission,"ended");
  assert.equal((await f.state()).current.replayPending,undefined,"scheduled recovery must close playable prefix on persistent 429");
  assert.equal(busyCalls,24,"scheduled recovery must spend the exact 24 attempts of 202dbf89c on 429");
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(1,true))));
});

test("paid media attempts: scheduled tick-boundary abort on attempt 3k still closes playable prefix in 8 ticks",async t=>{
  const { createSwarmLiveTransport } = await import("../services/community-live-swarm.ts");
  const f=await start(t);
  const clock=leaseClock(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  f.bee.control.beforeFile=async key=>{if(key===digest(2)) throw new Error("fixture_seed");};
  await f.put(segment(2));
  await f.drain();
  await f.interrupt(41_000);
  let roundCall=0, tickNum=0;
  f.bee.control.beforeFile=async(key,signal)=>{
    if(key!==digest(2)) return;
    roundCall++;
    if(roundCall<3 || tickNum>=8){
      clock.age(roundCall<3 ? 5_000 : 1_000);
      return Response.json({message:"stamp timeout"},{status:503});
    }
    const aborted=new Promise<never>((_,reject)=>{
      signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
    });
    clock.run(13_500);
    return aborted;
  };
  for(let i=0;i<10;i++){
    tickNum=i+1;
    roundCall=0;
    const sched=createSwarmLiveTransport(f.db,f.media,f.config,{
      recoverOnStart:false,releaseRecoveredLease:true,scheduledPrivate:{deadlineMs:Date.now()+15_000},
    });
    try { await sched.recover(); } finally { sched.close(); }
    if((await f.state()).current.replayPending===undefined) break;
    clock.age(60_000);
  }
  assert.equal(tickNum,8,"scheduled tick-boundary aborts on attempt 3k must advance rounds and close on tick 8");
  assert.equal((await f.state()).current.replayPending,undefined,"scheduled tick-boundary abort on attempt 3k must not loop forever");
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(1,true))));
});

test("paid media attempts: unreadable R2 object stays isolated in a running live slice and closes scheduled prefix at 24 attempts",async t=>{
  const { createSwarmLiveTransport } = await import("../services/community-live-swarm.ts");
  const now=Date.now, clock={elapsed:0};
  t.mock.method(Date,"now",()=>now()+clock.elapsed);
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  f.bee.control.beforeFile=async key=>{if(key===digest(2)||key===digest(3)) throw new Error("fixture_seed");};
  await f.put(segment(2));
  await f.put(segment(3));
  await f.drain();
  await f.interrupt(0);
  f.bee.control.beforeFile=async()=>{};
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='pending',attempts=0,reference=NULL,error=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path IN (?,?)").bind(...f.scope,segment(2),segment(3)).run();
  let r2Fails=0;
  const brokenMedia=new Proxy(f.media,{
    get(target,prop){
      if(prop==="get") return async (...args:Parameters<R2Bucket["get"]>)=>{
        if(String(args[0]).endsWith("/"+segment(2))){
          r2Fails++;
          throw new Error("fixture_r2_unreadable");
        }
        return target.get(...args);
      };
      const value=Reflect.get(target,prop);
      return typeof value==="function" ? value.bind(target) : value;
    },
  });
  const jobs:Promise<unknown>[]=[];
  const sliced=createSwarmLiveTransport(f.db,brokenMedia,f.config,{
    recoverOnStart:false,waitUntil(p){jobs.push(p);},
  });
  t.after(()=>sliced.close());
  await sliced.accept({
    broadcast:(await f.state()).current,captureId:f.capture,orderedCapture:true,
    path:segment(3),bytes:bytes(segment(3)),contentType:"video/mp4",
    segmentTiming:"3,"+time(3),captureCompletedAtMs:Date.now(),
  });
  await Promise.all(jobs);
  const seg3=(await f.journal()).find(r=>r.path===segment(3))!;
  const seg2Live=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(seg3.status,"confirmed","unreadable R2 on segment 2 must not abort healthy segment 3 in a live slice");
  assert.deepEqual([seg2Live.status,seg2Live.attempts],["failed",3]);
  await f.interrupt(41_000);
  r2Fails=0;
  for(let i=0;i<10;i++){
    const sched=createSwarmLiveTransport(f.db,brokenMedia,f.config,{
      recoverOnStart:false,releaseRecoveredLease:true,scheduledPrivate:{deadlineMs:Date.now()+15_000},
    });
    try { await sched.recover(); } finally { sched.close(); }
    if((await f.state()).current.replayPending===undefined) break;
    clock.elapsed+=60_000;
  }
  const seg2Closed=(await f.journal()).find(r=>r.path===segment(2))!;
  assert.equal(seg2Closed.status,"failed");
  assert.equal(seg2Closed.attempts,24,"scheduled recovery must exhaust the unreadable R2 object at 24 attempts");
  assert.equal(r2Fails,24,"scheduled recovery must attempt the unreadable R2 object exactly 24 times");
  assert.equal((await f.state()).current.replayPending,undefined,"scheduled recovery must close playable prefix");
  assert.deepEqual(await f.worker().readPlaylist(f.view),bytes(render(manifest(1,true))));
});

test("paid media attempts: lost D1 reply to startMediaUpload spends at most one attempt in a running live slice",async t=>{
  let dropOnce=true;
  const f=await start(t,undefined,db=>new Proxy(db,{
    get(target,prop){
      if(prop!=="prepare"){
        const value=Reflect.get(target,prop);
        return typeof value==="function" ? value.bind(target) : value;
      }
      return (sql:string)=>{
        const stmt=target.prepare(sql);
        if(!sql.includes("RETURNING attempts")) return stmt;
        return {bind:(...args:unknown[])=>({first:async()=>{
          const res=await stmt.bind(...args).first();
          if(dropOnce){dropOnce=false;throw new Error("fixture_lost_d1_reply");}
          return res;
        }})};
      };
    },
  }));
  const turn=f.installed();
  await f.put("init.m4s","init.m4s",turn.writer);
  await Promise.all(turn.jobs);
  assert.equal(dropOnce,false);
  const init=(await f.journal()).find(r=>r.path==="init.m4s")!;
  assert.equal(init.status,"confirmed");
  assert.equal(init.attempts,1,"lost D1 reply must not double-count an attempt in a running live slice");
});

test("paid media hang: a signal-ignoring upload in a running live slice ends at settlement and retries on the next turn",async t=>{
  const f=await start(t);
  const clock=leaseClock(t), hang=f.gate(Infinity);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  await f.interrupt(0);
  let hung=0;
  f.bee.control.beforeFile=async key=>{
    if(key===digest(2) && hung===0){
      hung++;
      await hang.promise;
    }
  };
  const first=f.installed();
  await f.put(segment(2),segment(2),first.writer);
  await f.put(segment(3),segment(3),first.writer);
  await f.put("live.m3u8",manifest(3,true),first.writer);
  await until(()=>hung===1 && f.bee.ack.includes(digest(3)));
  clock.run(20_500);
  await finishesWithin(Promise.all(first.jobs),5_000,"hanging media upload wedged the paid slice");
  assert.equal((await leaseState(f)).owner,null,"slice must release its lease after ending a hanging upload");
  const next=f.installed();
  await f.put(segment(2),segment(2),next.writer);
  await finishesWithin(Promise.all(next.jobs),5_000,"retry turn did not finish after hang");
  await replay(f,render(manifest(3,true)));
  assert.ok(f.bee.ack.includes(digest(2)) && f.bee.ack.includes(digest(3)));
});

test("paid media hang: sliced within timeout before slice.signal treats media and indirect playlist as LEASE_LOST",{timeout:60_000},async t=>{
  const { createSwarmLiveTransport } = await import("../services/community-live-swarm.ts");
  const f=await start(t);
  const clock=leaseClock(t), hang=f.gate(Infinity);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.drain();
  const indirect=manifest(1).replace("#EXTINF","#"+"p".repeat(4_000)+"\n#EXTINF");
  const indirectDigest=sha(bytes(render(indirect)));
  f.bee.control.beforeFile=async key=>{if(key===digest(2) || key===indirectDigest) throw new Error("fixture_seed");};
  await f.put(segment(2));
  await f.put("live.m3u8",indirect);
  await f.drain();
  await f.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) "+
    "WHERE community_id=? AND broadcast_id=?").bind(Date.now(),...f.scope).run();
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='pending',attempts=23,reference=NULL,error=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path=?").bind(...f.scope,segment(2)).run();
  await f.db.prepare("UPDATE live_swarm_publication_events SET status='pending',attempts=2,reference=NULL,feed_index=NULL,payload_sha256=NULL,error=NULL "+
    "WHERE community_id=? AND broadcast_id=? AND path='live.m3u8'").bind(...f.scope).run();
  let aged=false, hungFiles=0;
  const pacedMedia=new Proxy(f.media,{
    get(target,prop){
      if(prop==="get") return async (...args:Parameters<R2Bucket["get"]>)=>{
        const key=String(args[0]);
        if(!aged && (key.endsWith("/"+segment(2)) || key.endsWith("/live.m3u8"))){
          aged=true;
          clock.age(5_950);
        }
        return target.get(...args);
      };
      const value=Reflect.get(target,prop);
      return typeof value==="function" ? value.bind(target) : value;
    },
  });
  f.bee.control.beforeFile=async key=>{
    if(key===digest(2) || key===indirectDigest){
      if(++hungFiles===2) clock.age(4_500);
      await hang.promise;
    }
  };
  const jobs:Promise<unknown>[]=[];
  const sliced=createSwarmLiveTransport(f.db,pacedMedia,f.config,{
    recoverOnStart:false,waitUntil(p){jobs.push(p);},
  });
  t.after(()=>sliced.close());
  // Both segment-2 (attempts=23) and indirect live.m3u8 (attempts=2) enter within(14_050 ms) while slice.signal.aborted stays false.
  await sliced.accept({
    broadcast:(await f.state()).current,captureId:f.capture,orderedCapture:true,
    path:segment(2),bytes:bytes(segment(2)),contentType:"video/mp4",
    segmentTiming:"2,"+time(2),captureCompletedAtMs:Date.now(),
  });
  await finishesWithin(Promise.all(jobs),25_000,"within timeout did not settle the hanging uploads");
  assert.equal(hungFiles,2);
  assert.equal((await leaseState(f)).owner,null);
  const seg2=(await f.journal()).find(r=>r.path===segment(2))!;
  const pl=(await f.journal()).find(r=>r.path==="live.m3u8")!;
  assert.equal(seg2.status,"uploading","sliced within timeout must not mark segment-2 failed at attempt 24");
  assert.equal(pl.status,"uploading","sliced within timeout must not mark indirect playlist failed at attempt 3");
  // Next turn confirms both cleanly.
  f.bee.control.beforeFile=async()=>{};
  await f.drain();
  assert.equal((await f.journal()).find(r=>r.path===segment(2))!.status,"confirmed");
  assert.equal((await f.journal()).find(r=>r.path==="live.m3u8")!.status,"confirmed");
});

test("paid media hang: a slow 30 s living upload still succeeds in non-sliced mode",{timeout:60_000},async t=>{
  const { createSwarmLiveTransport } = await import("../services/community-live-swarm.ts");
  const f=await start(t);
  await f.put("init.m4s");
  await f.put(segment(1));
  await f.play(1);
  await f.drain();
  let tries=0;
  f.bee.control.beforeFile=async key=>{
    if(key===digest(2)){
      tries++;
      await pause(30_000);
    }
  };
  const cold=createSwarmLiveTransport(f.db,f.media,f.config,{recoverOnStart:false});
  t.after(()=>cold.close());
  await f.put(segment(2),segment(2),cold);
  await f.put("live.m3u8",manifest(2,true),cold);
  await cold.drain(f.view);
  assert.equal(tries,1,"a slow 30 s living upload must succeed on its first try");
  await f.interrupt(0);
  await replay(f,render(manifest(2,true)));
});
