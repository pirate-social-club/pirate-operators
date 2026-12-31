import assert from "node:assert/strict";
import type { Web2CollectorGraph } from "./web2-runtime-binding.ts";
import { discussionPolicy } from "../../services/linux-discussion-policy.ts";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { basename, dirname, join, resolve } from "node:path";
import { communityDanceRendererSocket, communityPinSocket, communitySpeechSocket, communityTelegramSocket } from "./community-release-path.ts";
import { SPEECH_RAISES, speechRaiseKeys, validateMaintenanceGraph } from "./web2-maintenance-transition.ts";
export interface NativeBinding {name:string;service?:string;text?:string;file?:string;durable?:{service:string;className:string};d1?:boolean;r2?:boolean}
export interface NativeGraph {
  /** Signed release only. No token or application binding. */
  privatePlayback?: import("./web2-live-release.ts").PrivateWriter;
  installationId:string;durableScope:string;releaseRoot:string;schemaPath:string;stateRoots:Record<string,string>;socket:string;
  applicationBindings:NativeBinding[];
  actors:Array<{service:string;module:string;role:string;namespaces:Array<{className:string;key:string}>;
    bindings:NativeBinding[]}>;
  requiredRoles:string[];queueConfiguration:unknown;maintenanceConfiguration:unknown;
  /** Added only by the verified installed policy when upgrading a persisted clock. */
  maintenancePredecessorConfiguration?: unknown;
  /** Added only by the installed policy. Only the speech ledger is given it. */
  speechDailyUnits?: number;
  speechMemberDailyUnits?: number;
  speechGuestDailyUnits?: number;
  directoryRuntimeBinding:string;allowedOrigins:string[];
  secretBindings:Array<{name:string;path:string}>;
  listenAddress:string;tls:{keyFile:string;certificateFile:string};
  migrationPlanFile:string;
  coldPlanFile?:string;
  probePlanFile:string;readbackKeyFile:string;
  /** Disposable local qualification only; absent on the public-provider path. */
  fixtureTransport?:{schema:"pirate.linux-local-fixture-transport/1";peer:string;routes:Array<{origin:string;upstream:string}>};
}
const q=JSON.stringify;
const binding=(v:NativeBinding)=>{
  assert(/^[A-Z][A-Z0-9_]*$/.test(v.name) && [v.service,v.text,v.file,v.durable,v.d1,v.r2].filter(x=>x!==undefined && x!==false).length===1,"native_binding_invalid");
  if(v.d1===true)return `(name=${q(v.name)},wrapped=(moduleName="cloudflare-internal:d1-api",innerBindings=[(name="fetcher",service="d1-entry")]))`;
  if(v.r2===true)return `(name=${q(v.name)},r2Bucket="media-entry")`;
  if(v.service!==undefined)return `(name=${q(v.name)},service=${q(v.service)})`;
  if(v.file!==undefined){assert(v.file.startsWith("/"));return `(name=${q(v.name)},text=embed ${q(v.file)})`;}
  if(v.durable!==undefined)return `(name=${q(v.name)},durableObjectNamespace=(serviceName=${q(v.durable.service)},className=${q(v.durable.className)}))`;
  assert(!/KEY|SECRET|TOKEN|PASSWORD/.test(v.name),"public_release_contains_secret_binding");return `(name=${q(v.name)},text=${q(v.text)})`;
};
/** Supplied separately by the installer, never by the release graph. Only
 * a paired serve boot supplies a checked playback lifetime. */
interface PrivateLiveRead { generation: number; originalDigest: string; feedOwner: string; bootLocal?: true; author?: true }

function privateLiveBindings(g: NativeGraph, option: PrivateLiveRead, bootId: string, bootLocal: boolean) {
  const { generation, originalDigest, feedOwner } = option;
  assert(Number.isSafeInteger(generation) && generation > 0 && /^[a-f0-9]{64}$/.test(originalDigest) &&
    /^[a-f0-9]{40}$/.test(feedOwner), "private_live_identity_required");
  const setting = (name: string) => {
    const entries = g.applicationBindings.filter(b => b.name === name);
    assert(entries.length === 1 && entries[0]!.text, "private_live_setting_required");
    return entries[0]!.text;
  };
  const liveSecrets = g.secretBindings.filter(b => b.name.startsWith("LIVE_"));
  assert(liveSecrets.length === 1 && liveSecrets[0]!.name === "LIVE_SWARM_FEED_PRIVATE_KEY" &&
    !g.applicationBindings.some(b => b.name === "LIVE_SWARM_POSTAGE_BATCH_ID"), "private_live_paid_only");
  const identity = { bootId, generation, originalDigest, feedOwner, hostInstallationId: g.installationId,
    durableScope: g.durableScope, nodeUrl: setting("LIVE_SWARM_NODE_URL"), gatewayUrl: setting("LIVE_SWARM_GATEWAY_URL"),
    paidOwner: setting("LIVE_PAID_OWNER"), hostWallet: setting("LIVE_HOST_WALLET") };
  return [
    ...(Object.hasOwn(option, "author") ? [binding({ name: "COMMUNITY_LIVE_AUTHOR_SERVICE", service: "community-live-author" })] : []),
    binding({ name: "COMMUNITY_LIVE_WRITER_SERVICE", service: "community-live-writer" }),
    binding({ name: "NATIVE_LIVE_WRITER_JSON", text: q(bootLocal ? { ...identity, bootLocal: true } : identity) }),
    // Without the private selector even the ordinary Bee URL must be absent.
    ...g.applicationBindings.filter(b => b.name !== "LIVE_SWARM_NODE_URL").map(binding),
  ];
}

type PolicyGraph = Pick<NativeGraph, "applicationBindings" | "allowedOrigins" | "fixtureTransport" | "secretBindings">;
function setting(g: PolicyGraph, name: string) {
  const rows = g.applicationBindings.filter(b => b.name === name);
  assert(!g.secretBindings.some(b => b.name === name) && rows.length <= 1 &&
    (!rows.length || (typeof rows[0]!.text === "string" && Object.keys(rows[0]!).length === 2)), "discussion_binding_invalid");
  return rows[0]?.text;
}

const discussionOrigins = ["https://bridge.very.org", "https://verify.very.org"] as const;

export function discussionRequest(g: PolicyGraph, { dormant = false }: { dormant?: boolean } = {}) {
  const text = setting(g, "SONG_ENGAGEMENT_PROFILE_JSON");
  if (text === undefined || JSON.parse(text)?.requested !== true) return;
  // Never let an environment file shadow either effective policy.
  setting(g, "REWARDS_PROFILE_JSON");
  if (!dormant) {
    assert(!g.fixtureTransport && discussionOrigins.every(origin =>
      g.allowedOrigins.includes(origin)), "discussion_official_transport_required");
  }
  return text;
}

export function requireDiscussionContinuity(prior: PolicyGraph, next: PolicyGraph) {
  const request = discussionRequest(prior);
  assert(request === discussionRequest(next), "discussion_request_changed");
  return request;
}

export interface DiscussionLaunch {
  generation: number; communityId: string; originalDigest: string; launchDigest: string; upgradeDigest: string | null;
}

export function discussionBinding(g: NativeGraph, bootId: string, launch: DiscussionLaunch) {
  const profile = discussionRequest(g), rewards = setting(g, "REWARDS_PROFILE_JSON");
  assert(profile && discussionPolicy(profile, rewards).communityId === launch.communityId, "discussion_policy_changed");
  const { generation, originalDigest, launchDigest, upgradeDigest } = launch;
  assert(Number.isSafeInteger(generation) && generation > 0 &&
    (generation === 1 ? upgradeDigest === null : typeof upgradeDigest === "string" && /^[a-f0-9]{64}$/.test(upgradeDigest)) &&
    [originalDigest, launchDigest, bootId].every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)),
    "discussion_launch_invalid");
  return q({ schema: "pirate.linux-discussion-serve/1", bootId, installationId: g.installationId,
    generation, originalDigest, launchDigest, upgradeDigest, policyDigest: nativeDigest([profile, rewards ?? null]) });
}

// Only the installed launcher supplies a practice digest (or explicit
// absence). Graph validation and ordinary render callers supply neither.
export function collectorInputs(g: NativeGraph, mode: string, practiceActivationDigest?: string | null) {
  if (mode !== "serve" || practiceActivationDigest === undefined ||
      !Object.hasOwn(g, "recognitionCollector")) return;
  const publishing = g.applicationBindings.filter(b => b.name === "WEB2_PUBLISHING_ACTIVATION_JSON");
  if (!publishing.length) return; // Publishing was withheld for this boot.
  const refusal = "collector_loaded_invalid";
  assert((g as Web2CollectorGraph).recognitionCollector && publishing.length === 1 &&
    ![...g.applicationBindings, ...g.actors.flatMap(a => a.bindings)].some(b =>
      b.service === "startup" || b.durable?.service === "startup") &&
    publishing[0]!.file && Object.keys(publishing[0]!).length === 2 &&
    !g.secretBindings.some(b => ["DB", "WEB2_PUBLISHING_ACTIVATION_JSON", "COMMUNITY_DEPLOYMENT_PROFILE_JSON"].includes(b.name)),
    refusal);
  const recognition = setting(g, "RECOGNITION_PROFILE_JSON");
  const practiceProfile = setting(g, "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON") ?? null;
  const danceExpiry = setting(g, "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT") ?? null;
  assert(recognition && (practiceActivationDigest === null ? practiceProfile === null && danceExpiry === null :
    typeof practiceActivationDigest === "string" && /^[a-f0-9]{64}$/.test(practiceActivationDigest) && practiceProfile), refusal);
  return { file: publishing[0]!.file, recognition, practiceProfile, danceExpiry, practiceActivationDigest };
}

/** The service's own socket for one serve boot. Nothing for a server whose
 * folders cannot carry it: such a boot starts without collection. */
export function collectorCallbackSocket(g: Pick<NativeGraph, "readbackKeyFile" | "socket">, runtimeSocket: string) {
  const inputs = dirname(g.readbackKeyFile), path = join(inputs, "collector.sock"), boot = basename(dirname(runtimeSocket));
  if (basename(inputs) === "inputs" && resolve(inputs) === inputs && g.readbackKeyFile === join(inputs, "readback.key") &&
      Buffer.byteLength(path) <= 107 && /^boot-[a-zA-Z0-9]{6}$/.test(boot) &&
      runtimeSocket === join(dirname(g.socket), boot, "serve.sock")) return path;
}

/** Actual native services, not the diagnostic ledger. Unknown selected actors
 * or final Directory binding refuse; the caller supplies exact accepted bytes. */
export function renderFullNativeConfig(g:NativeGraph,mode:"serve"|"initialize"|"cold-reconcile"="serve",bootId?:string,nativeOriginalFile?:string,runtimeSocket=g.socket,communityPins=false,communitySpeech=false,communityTelegram=false,communityDanceRenderer=false,nativeUpgradeFile?:string,upgradeJournalRoot?:string,privateLive?:PrivateLiveRead,discussion?:DiscussionLaunch,practiceActivationDigest?:string|null,collectorSocket?:string) {
  validateMaintenanceGraph(g);
  const reserved = ["LIVE_PRIVATE_WRITER", "COMMUNITY_LIVE_WRITER_SERVICE", "COMMUNITY_LIVE_AUTHOR_SERVICE", "NATIVE_LIVE_WRITER_JSON"];
  const privateService = (name?: string) => name === "community-live-writer" || name === "community-live-author";
  const declared = [...g.applicationBindings, ...g.actors.flatMap(a => a.bindings)];
  // Never let the graph supply either side of the private service.
  const collectorService = (name?: string) => name === "collector-launch" || name === "collector-authority";
  assert(![...declared, ...g.secretBindings].some(b =>
    ["NATIVE_COLLECTOR_JSON", "COLLECTOR_LAUNCH", "COLLECTOR_SESSION", "COLLECTOR_AUTHORITY"].includes(b.name)) &&
    !declared.some(b => collectorService(b.service) || collectorService(b.durable?.service)) &&
    !g.actors.some(a => collectorService(a.service)), "reserved_collector_binding");
  const authority = ["NATIVE_DISCUSSION_JSON", "DISCUSSION_LAUNCH", "UPGRADE_HOLD", "SONG_ENGAGEMENT", "SONG_ENGAGEMENT_VERY"];
  assert(![...declared, ...g.secretBindings].some(b => authority.includes(b.name)) &&
    !declared.some(b => b.service === "discussion-launch" || b.durable?.service === "discussion-launch") &&
    !g.actors.some(a => a.service === "discussion-launch"), "reserved_discussion_binding");
  assert(![...declared, ...g.secretBindings].some(b => reserved.includes(b.name)) &&
    !declared.some(b => privateService(b.service) || privateService(b.durable?.service)) &&
    !g.actors.some(a => privateService(a.service)), "reserved_private_live_binding");
  if (privateLive !== undefined)
    assert(privateLive && mode === "serve" && nativeOriginalFile, "private_live_original_required");
  if (g.privatePlayback) assert(!g.secretBindings.some(b => b.name === "LIVE_SWARM_NODE_AUTH_TOKEN"), "private_live_direct_token");
  const initialize=mode!=="serve";
  assert(runtimeSocket===g.socket || runtimeSocket.startsWith("/run/") && !runtimeSocket.split("/").includes(".."),"private_per_boot_control_socket_required");
  assert(initialize || (typeof bootId==="string" && /^[a-f0-9]{64}$/.test(bootId)),"fresh_actual_process_boot_identity_required");
  assert(g.installationId.length>0 && !/[\x00-\x1f\x7f]/.test(g.installationId) && /^[a-f0-9]{64}$/.test(g.durableScope) && g.releaseRoot.startsWith("/") && g.socket.startsWith("/"));
  assert(g.directoryRuntimeBinding.length>0,"accepted_directory_runtime_binding_required");
  assert(g.listenAddress.length>0 && g.tls.keyFile.startsWith("/") && g.tls.certificateFile.startsWith("/"));
  assert(g.applicationBindings.every(x=>!/KEY|SECRET|TOKEN|PASSWORD/.test(x.name)),"public_release_contains_secret_binding");
  assert(g.secretBindings.every(x=>/^[A-Z][A-Z0-9_]*$/.test(x.name) && x.path.startsWith("/")));
  const telegramEnabled = typeof g.stateRoots.telegram === "string" && g.stateRoots.telegram.length > 0;
  const scope=g.durableScope,roles=new Set(["application","database","objects","jobs","scheduler","assets",...(telegramEnabled?["telegram"]:[]),...g.actors.map(x=>x.role)]);
  assert((g.queueConfiguration as {scope?:string}).scope===scope && (g.maintenanceConfiguration as {scope?:string}).scope===scope,"original_durable_scope_binding_required");
  assert(g.requiredRoles.every(x=>roles.has(x)),"selected_service_graph_incomplete");
  for(const key of ["database","objects","jobs","scheduler"])assert(g.stateRoots[key]?.startsWith("/"),"native_durable_root_required");
  const module=(file:string)=>{assert(/^[A-Za-z0-9_.-]+$/.test(file));return g.releaseRoot+"/"+file;};
  const disk=(name:string,path:string)=>`(name=${q(name)},disk=(path=${q(path)},writable=true,allowDotfiles=true))`;
  const worker=(name:string,file:string,bindings:string,namespaces="",storage?:string,outbound="deny",experimental=false)=>
    `(name=${q(name)},worker=(modules=[(name="entry.mjs",esModule=embed ${q(module(file))})],compatibilityDate="2026-08-06",
       compatibilityFlags=${JSON.stringify(["nodejs_compat","service_binding_extra_handlers",...(experimental?["experimental"]:[])])},bindings=[${bindings}],
       ${namespaces?"durableObjectNamespaces=["+namespaces+"],":""}${storage?"durableObjectStorage=(localDisk="+q(storage)+"),":""}globalOutbound=${q(outbound)}))`;
  const ns=(service:string,cls:string,key:string)=>`(className=${q(cls)},uniqueKey=${q(key)},enableSql=true)`;
  const doBinding=(name:string,service:string,cls:string)=>`(name=${q(name)},durableObjectNamespace=(serviceName=${q(service)},className=${q(cls)}))`;
  const objectEntry=(name:string,service:string,cls:string,namespace:string)=>worker(name,"object-entry.worker.js",
    `(name="MINIFLARE_NAMESPACE",text=${q(namespace)}),${doBinding("MINIFLARE_OBJECT",service,cls)}`);
  const fixture=g.fixtureTransport;
  if(fixture){
    assert(fixture.schema==="pirate.linux-local-fixture-transport/1" && fixture.routes.length>0 && fixture.routes.length<=16);
    const numbers=fixture.peer.split(".").map(Number);
    assert(numbers.length===4 && numbers.every(n=>Number.isInteger(n)&&n>=0&&n<=255) &&
      numbers.join(".")===fixture.peer && (numbers[0]===10 || numbers[0]===172 && numbers[1]!>=16 && numbers[1]!<=31 ||
      numbers[0]===192 && numbers[1]===168),"explicit_private_fixture_peer_required");
    assert(new Set(fixture.routes.map(x=>x.origin)).size===fixture.routes.length);
    for(const route of fixture.routes){
      const origin=new URL(route.origin),target=new URL(route.upstream);
      assert(["https:","http:"].includes(origin.protocol) && origin.origin===route.origin && g.allowedOrigins.includes(route.origin) &&
        (origin.hostname==="127.0.0.1" || origin.hostname==="localhost" || origin.hostname.endsWith(".example") || origin.hostname.endsWith(".test")),
        "fixture_cannot_replace_public_provider");
      assert(target.protocol==="http:" && target.hostname===fixture.peer && target.port && !target.username && !target.password &&
        !target.search && !target.hash && /^\/fixture\/[a-z0-9-]+$/.test(target.pathname),"exact_owned_fixture_route_required");
    }
  }
  // Everything that begins work by itself asks here first. See upgrade-hold.ts.
  const hold=upgradeJournalRoot===undefined?[]:['(name="UPGRADE_HOLD",service="upgrade-hold")'];
  const services=[
    ...(upgradeJournalRoot===undefined?[]:['(name="upgrade-hold",disk=(path='+q(upgradeJournalRoot)+',writable=false))']),
    objectEntry("d1-entry","d1-backend","D1DatabaseObject","database-"+scope),
    worker("d1-backend","database.worker.js","",ns("d1-backend","D1DatabaseObject","database-v1-"+scope),"database-storage","deny",true),
    objectEntry("media-entry","media-backend","R2BucketObject","objects-"+scope),
    worker("media-backend","bucket.worker.js",`(name="MINIFLARE_BLOBS",service="object-storage")`,
      ns("media-backend","R2BucketObject","objects-v1-"+scope),"object-storage","deny",true),
    worker("queue","queue.mjs",doBinding("QUEUE_STATE","queue","PersistentQueue")+
      ',(name="CONSUMER",service="application"),(name="QUEUE_CONFIGURATION",text='+[q(JSON.stringify(g.queueConfiguration))+')',...hold].join(","),
      ns("queue","PersistentQueue","queue-v1-"+scope),"queue-storage"),
    worker("scheduler","maintenance.mjs",doBinding("MAINTENANCE_STATE","scheduler","PersistentMaintenance")+
      ',(name="CONSUMER",service="application"),(name="MAINTENANCE_CONFIGURATION",text='+q(JSON.stringify(g.maintenanceConfiguration))+')'+
      (g.maintenancePredecessorConfiguration === undefined ? "" :
        ',(name="MAINTENANCE_PREDECESSOR_CONFIGURATION",text='+q(JSON.stringify(g.maintenancePredecessorConfiguration))+')')+hold.map(x=>","+x).join(""),
      ns("scheduler","PersistentMaintenance","maintenance-v1-"+scope),"scheduler-storage"),
    disk("database-storage",g.stateRoots.database!),disk("object-storage",g.stateRoots.objects!),
    disk("queue-storage",g.stateRoots.jobs!),disk("scheduler-storage",g.stateRoots.scheduler!),
    '(name="asset-files",disk=(path='+q(g.releaseRoot+"/assets")+',writable=false))',
    worker("assets","assets.worker.mjs",'(name="FILES",service="asset-files"),(name="ASSET_INDEX_JSON",text=embed '+q(g.releaseRoot+"/asset-index.json")+')'),
    worker("egress",fixture?"web2-fixture-egress.worker.mjs":"egress-policy.worker.mjs",
      fixture?'(name="FIXTURE_ROUTES_JSON",text='+q(JSON.stringify(fixture.routes))+')':
        '(name="ALLOWED_ORIGINS",text='+q(JSON.stringify(g.allowedOrigins))+')',"",undefined,fixture?"fixture-peer":"internet"),
    ...(fixture?['(name="fixture-peer",network=(allow=['+q(fixture.peer+"/32")+']))']:[]),
    '(name="internet",network=(allow=["public"],tlsOptions=(trustBrowserCas=true)))',
    worker("deny","deny.worker.mjs",""),
  ];
  assert(communitySpeech || !g.actors.some(a=>a.bindings.some(b=>b.service==="community-speech")),"community_speech_service_required");
  assert(communityDanceRenderer || !g.actors.some(a=>a.bindings.some(b=>b.service==="community-dance-renderer")),"community_dance_renderer_service_required");
  assert(Boolean(fixture) || !g.actors.some(a=>a.bindings.some(b=>b.name==="RENDERER_UPSTREAM_URL")),"dance_renderer_upstream_url_fixture_only");
  for(const actor of g.actors){
    assert(/^[a-z][a-z0-9-]*$/.test(actor.service));
    const store="actor-"+actor.service;assert(g.stateRoots[actor.role]?.startsWith("/"));
    if(actor.namespaces.length)services.push(disk(store,g.stateRoots[actor.role]!));
    const actorOutbound = actor.bindings.some(b=>b.service==="community-dance-renderer") && !actor.bindings.some(b=>b.name==="RENDERER_UPSTREAM_URL") ? "deny" : "egress";
    services.push(worker(actor.service,actor.module,[...actor.bindings.map(binding),
      ...(actor.namespaces.some(x=>x.className==="SpeechBudget")?speechRaiseKeys.filter(key=>g[key]!==undefined).map(key=>binding({name:SPEECH_RAISES[key],text:String(g[key])})):[]),
      ...(actor.namespaces.length?hold:[])].join(","),
      actor.namespaces.map(x=>ns(actor.service,x.className,x.key)).join(","),actor.namespaces.length?store:undefined,actorOutbound));
  }
  if (discussion !== undefined) {
    const boot = dirname(runtimeSocket), socket = join(boot, "song.sock");
    assert(mode === "serve" && nativeOriginalFile && upgradeJournalRoot && upgradeJournalRoot === g.stateRoots.configuration &&
      Boolean(nativeUpgradeFile) === (discussion.generation > 1) && /^boot-[a-zA-Z0-9]{6}$/.test(basename(boot)) &&
      runtimeSocket === join(dirname(g.socket), basename(boot), "serve.sock") && Buffer.byteLength(socket) <= 107,
      "discussion_serve_required");
    services.push('(name="discussion-launch",external=(address='+q("unix:"+socket)+',http=()))');
  }
  if (telegramEnabled) {
    assert(g.stateRoots.telegram!.startsWith("/"), "native_durable_root_required");
    services.push(disk("telegram-storage", g.stateRoots.telegram!));
  }
  // One choice controls both the private service and the application's
  // requirement for a second, disposable reader lifetime.
  const bootLocal = privateLive !== undefined && Object.hasOwn(privateLive, "bootLocal");
  if (privateLive) {
    const boot = dirname(runtimeSocket);
    if (bootLocal) assert(privateLive.bootLocal === true && /^boot-[a-zA-Z0-9]{6}$/.test(basename(boot)) &&
      runtimeSocket === join(dirname(g.socket), basename(boot), "serve.sock"), "private_live_boot_required");
    if (Object.hasOwn(privateLive, "author")) {
      const author = join(boot, "author.sock");
      assert(privateLive.author === true && bootLocal && g.privatePlayback &&
        g.privatePlayback.feedOwner === "0x" + privateLive.feedOwner && Buffer.byteLength(author) <= 107, "private_live_boot_required");
      services.push('(name="community-live-author",external=(address='+q("unix:"+author)+',http=()))');
    }
    const socket = bootLocal ? join(boot, "live.sock") : join(dirname(g.socket), "private-live", "community-live-writer.sock");
    services.push('(name="community-live-writer",external=(address='+q("unix:"+socket)+',http=()))');
  }
  if (communityPins) services.push('(name="community-pinner",external=(address='+q("unix:"+communityPinSocket(g.readbackKeyFile))+',http=()))');
  if (communitySpeech) services.push('(name="community-speech",external=(address='+q("unix:"+communitySpeechSocket(g.readbackKeyFile))+',http=()))');
  if (communityTelegram) services.push('(name="community-telegram",external=(address='+q("unix:"+communityTelegramSocket(g.readbackKeyFile))+',http=()))');
  if (communityDanceRenderer) services.push('(name="community-dance-renderer",external=(address='+q("unix:"+communityDanceRendererSocket(g.readbackKeyFile))+',http=()))');
  assert(!g.applicationBindings.some(x=>["DB","MEDIA","JOBS","ASSETS","COMMUNITY_PIN_SERVICE","COMMUNITY_SPEECH_SERVICE","COMMUNITY_TELEGRAM_SERVICE","COMMUNITY_DANCE_RENDERER_SERVICE","COMMUNITY_DEPLOYMENT_PROFILE_JSON",
    "NATIVE_APPLICATION_ORIGINAL_JSON","NATIVE_APPLICATION_UPGRADE_JSON","NATIVE_READBACK_KEY",...(telegramEnabled?["TELEGRAM_SIGNUP_FREE"]:[])].includes(x.name)));
  assert(!g.secretBindings.some(x=>["NATIVE_APPLICATION_ORIGINAL_JSON","NATIVE_APPLICATION_UPGRADE_JSON","NATIVE_READBACK_KEY","COMMUNITY_PIN_SERVICE","COMMUNITY_SPEECH_SERVICE","COMMUNITY_TELEGRAM_SERVICE","COMMUNITY_DANCE_RENDERER_SERVICE","TELEGRAM_SIGNUP_FREE"].includes(x.name)),"reserved_native_authority_binding");
  if(nativeOriginalFile)assert(nativeOriginalFile.startsWith("/"));
  if(nativeUpgradeFile)assert(nativeOriginalFile && nativeUpgradeFile.startsWith("/"),"native_upgrade_requires_original");
  const collector = collectorInputs(g, mode, practiceActivationDigest);
  if (collector) assert(nativeOriginalFile, "collector_loaded_invalid");
  // Chosen by the launcher for its own boot. No graph field selects it.
  let callback = "";
  if (collectorSocket !== undefined) {
    assert(collector && upgradeJournalRoot && upgradeJournalRoot === g.stateRoots.configuration &&
      collectorSocket === collectorCallbackSocket(g, runtimeSocket), "collector_socket_invalid");
    services.push('(name="collector-authority",external=(address='+q("unix:"+collectorSocket)+',http=()))');
    callback = binding({ name: "COLLECTOR_AUTHORITY", service: "collector-authority" }) + ",";
  }
  services.push(worker("application","application.mjs",
    '(name="DB",wrapped=(moduleName="cloudflare-internal:d1-api",innerBindings=[(name="fetcher",service="d1-entry")])),'
    +'(name="MEDIA",r2Bucket="media-entry"),(name="JOBS",queue=(name="queue")),(name="ASSETS",service="assets"),'
    +'(name="COMMUNITY_DEPLOYMENT_PROFILE_JSON",text='+q(g.directoryRuntimeBinding)+'),'
    +(telegramEnabled?doBinding("TELEGRAM_SIGNUP_FREE","application","TelegramSignupFreeState")+',':'')
    +(communityPins?'(name="COMMUNITY_PIN_SERVICE",service="community-pinner"),':'')
    +(communitySpeech?'(name="COMMUNITY_SPEECH_SERVICE",service="community-speech"),':'')
    +(communityTelegram?'(name="COMMUNITY_TELEGRAM_SERVICE",service="community-telegram"),':'')
    +(nativeOriginalFile?'(name="NATIVE_APPLICATION_ORIGINAL_JSON",text=embed '+q(nativeOriginalFile)+'),'
      +(nativeUpgradeFile?'(name="NATIVE_APPLICATION_UPGRADE_JSON",text=embed '+q(nativeUpgradeFile)+'),':'')
      +'(name="NATIVE_READBACK_KEY",text=embed '+q(g.readbackKeyFile)+'),':'')
    +callback
    +(collector ? binding({ name: "NATIVE_COLLECTOR_JSON", text: q({ bootId, practiceActivationDigest }) }) + "," : "")
    +(discussion ? binding({ name: "NATIVE_DISCUSSION_JSON", text: discussionBinding(g, bootId!, discussion) }) +
      ',(name="DISCUSSION_LAUNCH",service="discussion-launch"),' : '')
    +[...hold,...(privateLive ? privateLiveBindings(g, privateLive, bootId!, bootLocal) : g.applicationBindings.filter(b =>
      !g.privatePlayback || b.name !== "LIVE_SWARM_NODE_URL").map(binding)),...g.secretBindings.map(x=>'(name='+q(x.name)+',text=embed '+q(x.path)+')')].join(","),
    telegramEnabled?ns("application","TelegramSignupFreeState","telegram-signup-free-v1-"+scope):"",
    telegramEnabled?"telegram-storage":undefined,
    "egress"));
  assert(g.stateRoots.readiness?.startsWith("/"),"persistent_handler_readback_root_required");
  services.push(disk("readback-storage",g.stateRoots.readiness!));
  services.push(worker("readiness","selected-handler-observer.worker.mjs",
    '(name="APPLICATION",service="application"),'+doBinding("AUDIT","readiness","HandlerReadbackAudit")
    +',(name="PROBE_PLAN_JSON",text=embed '+q(g.probePlanFile)+')',
    ns("readiness","HandlerReadbackAudit","readback-v1-"+scope),"readback-storage"));
  services.push(worker("startup","full-startup.worker.mjs",
    '(name="QUEUE",service="queue"),(name="SCHEDULER",service="scheduler"),(name="BOOT_ID",text='+q(bootId??"")+'),'
    +callback
    +(collector ? '(name="COLLECTOR_LAUNCH",service=(name="application",entrypoint="collectorLoaded")),'
      + '(name="COLLECTOR_SESSION",service=(name="application",entrypoint="collectorSession")),' : "")
    +doBinding("BOOT_STATE","startup","BootAdmission"),ns("startup","BootAdmission","boot-admission-v1-"+scope),"readback-storage"));
  services.push(worker("gateway","full-gateway.worker.mjs",'(name="APPLICATION",service="application"),(name="STARTUP",service="startup"),(name="OBSERVER",service="readiness"),'
    +'(name="READBACK_KEY",text=embed '+q(g.readbackKeyFile)+')'));
  if(initialize)services.push(worker("initialize","maintenance.bootstrap.mjs",
    '(name="DB",wrapped=(moduleName="cloudflare-internal:d1-api",innerBindings=[(name="fetcher",service="d1-entry")])),(name="MEDIA",r2Bucket="media-entry"),'
    +'(name="MIGRATION_PLAN_JSON",text=embed '+q(g.migrationPlanFile)+')'
    +(nativeOriginalFile?',(name="NATIVE_APPLICATION_ORIGINAL_JSON",text=embed '+q(nativeOriginalFile)+')':'')
    +(nativeUpgradeFile?',(name="NATIVE_APPLICATION_UPGRADE_JSON",text=embed '+q(nativeUpgradeFile)+')':'')));
  if(mode==="cold-reconcile") {
    assert(typeof g.coldPlanFile==="string" && g.coldPlanFile.startsWith("/"),"explicit_cold_reconciliation_plan_required");
    assert(g.stateRoots.reconciliation?.startsWith("/"),"reconciliation_durable_root_required");
    services.push(disk("reconciliation-storage",g.stateRoots.reconciliation!));
    services.push(worker("cold-reconcile","cold-reconcile.worker.mjs",
      '(name="DB",wrapped=(moduleName="cloudflare-internal:d1-api",innerBindings=[(name="fetcher",service="d1-entry")])),(name="COLD_PLAN_JSON",text=embed '+q(g.coldPlanFile)+'),'
      +doBinding("AUDIT","cold-reconcile","RestoreAudit"),ns("cold-reconcile","RestoreAudit","restore-audit-v1-"+scope),"reconciliation-storage"));
  }
  const coldOnly=["d1-entry","d1-backend","media-entry","media-backend","database-storage","object-storage","deny","initialize","cold-reconcile","reconciliation-storage"];
  const selectedServices=mode==="serve"?services:services.filter(s=>coldOnly.some(name=>s.startsWith('(name='+q(name)+',')));
  // No queue/scheduler/selected application namespaces are registered during
  // cold reconciliation: restored alarms cannot run before domain admission.
  assert(g.schemaPath===g.releaseRoot+"/workerd.capnp","exact_installed_workerd_schema_required");
  return 'using Workerd=import '+q(g.schemaPath)+';\nconst config :Workerd.Config=(extensions=[(modules=['
    +'(name="miniflare:shared",esModule=embed '+q(module("shared.worker.js"))+'),'
    +'(name="miniflare:zod",esModule=embed '+q(module("zod.worker.js"))+')])],services=['+selectedServices.join(",\n")
    +'],sockets=['+(initialize?'(name="initialize",address='+q("unix:"+runtimeSocket)+',http=(),service='+q(mode==="cold-reconcile"?"cold-reconcile":"initialize")+')':
      '(name="application",address='+q(g.listenAddress)+',https=(options=(),tlsOptions=(keypair=(privateKey=embed '+q(g.tls.keyFile)+',certificateChain=embed '+q(g.tls.certificateFile)+'))),service="gateway"),(name="private-startup",address='+q('unix:'+runtimeSocket)+',http=(),service="startup")')+']);\n';
}

