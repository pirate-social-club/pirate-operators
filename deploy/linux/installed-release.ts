import assert from "node:assert/strict";
import {open,readFile,lstat,readdir,realpath} from "node:fs/promises";
import {join,dirname} from "node:path";
import {createHash} from "node:crypto";
import {canonicalDigest,canonicalPublicKeyIdentity,readPrivateJSON,verifyRecord,type SignedRecord,type TrustAnchor} from "./installed-records.ts";
import {immutableRecord} from "./installed-records.ts";
import {type OperationLease} from "./backend-state.ts";
import {type NativeGraph,renderFullNativeConfig} from "./full-native-config.ts";
export interface FullRelease {
  schema:"pirate.complete-linux-release/1"|"pirate.complete-linux-web2-release/1";sourceHead:string;sourceTree:string;root:string;
  sourceRoot:string;
  execution:{node:"toolchain/node";nodeSha256:string;nodeVersion:"v24.18.1";
    loader:"toolchain/node_modules/tsx/dist/loader.mjs";tsxVersion:"4.20.6";backend:"source/backend.ts"};
  files:Record<string,string>;sourceHashes:Record<string,string>;requiredRoles:string[];
  graph:NativeGraph;artifactDigest:string;sourceDigest:string;imageId:string;
}
/** Installed bytes before enrollment. It contains no community identity,
 * deployment binding, origin or runtime graph. */
export interface Web2BootstrapRelease extends Omit<FullRelease,"schema"|"graph"|"requiredRoles"> {
  schema:"pirate.linux-web2-bootstrap-release/1";
}
const digest=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
/** The caller owns the buffer and must not share it between concurrent calls.
 * A new buffer per chunk leaves the startup processes holding that memory. */
const digestFile=async(path:string,buffer:Uint8Array,signal?:AbortSignal)=>{
  const hash=createHash("sha256"),file=await open(path,"r");
  try{
    for(;;){
      signal?.throwIfAborted();
      const {bytesRead}=await file.read(buffer,0,buffer.byteLength,null);
      if(bytesRead===0)return hash.digest("hex");
      hash.update(buffer.subarray(0,bytesRead));
    }
  }finally{await file.close();}
};
export function installedExecutionPaths(release:FullRelease|Web2BootstrapRelease) {
  assert(release.root.startsWith("/") && release.sourceRoot===join(release.root,"source"),"single_installed_source_root_required");
  if("graph" in release)assert(release.graph.releaseRoot===release.root,"single_installed_release_root_required");
  const e=release.execution;
  assert(e?.node==="toolchain/node" && e.nodeVersion==="v24.18.1" && e.tsxVersion==="4.20.6" &&
    e.loader==="toolchain/node_modules/tsx/dist/loader.mjs" && e.backend==="source/backend.ts","pinned_installed_execution_required");
  assert(/^[a-f0-9]{64}$/.test(e.nodeSha256) && release.files[e.node]===e.nodeSha256,"installed_node_digest_changed");
  const web2=release.schema!=="pirate.complete-linux-release/1";
  for(const path of [e.loader,e.backend,"source/package.json","source/deploy/linux/local-install-main.ts",
    "source/deploy/linux/local-installation.ts",
    ...(web2?["source/deploy/linux/web2-local-installation.ts","source/deploy/linux/web2-launch.ts",
      "source/deploy/linux/web2-service.ts",
      "source/deploy/linux/web2-runtime-binding.ts",
      "source/packages/community/web2-native-business-binding.ts"]:
      ["source/deploy/linux/local-target-services.ts","source/deploy/linux/shared-v2-result-producer.ts"]),
    "toolchain/node_modules/tsx/package.json","wizard/index.html"])
    assert(Object.hasOwn(release.files,path),"complete_installed_runtime_closure_required: "+path);
  return {node:join(release.root,e.node),loader:join(release.root,e.loader),backend:join(release.root,e.backend),
    main:join(release.sourceRoot,web2?"deploy/linux/web2-service.ts":"deploy/linux/local-install-main.ts"),wizardDist:join(release.root,"wizard")};
}
/** What a file or directory looked like when it was checked. Every write, rename,
 * link and change of mode or owner moves ctime, which no user can set back. */
const pathState=async(path:string)=>{
  const s=await lstat(path,{bigint:true});
  return {s,state:[s.dev,s.ino,s.size,s.mode,s.nlink,s.mtimeNs,s.ctimeNs].join(":")};
};
/** Every release file and every directory above one, down to the root "". */
function treePaths(release:FullRelease|Web2BootstrapRelease) {
  const paths=new Set([""]);
  for(const file of Object.keys(release.files))
    for(let path=file;path!==".";path=dirname(path))paths.add(path);
  return [...paths];
}
const stateDigest=(release:FullRelease|Web2BootstrapRelease,states:ReadonlyMap<string,string>)=>
  canonicalDigest(Object.fromEntries(treePaths(release).map(path=>[path,states.get(path)!])));
/** The same digest without reading any contents. A directory's ctime also moves
 * when an entry in it is added or removed. */
async function readTreeState(release:FullRelease|Web2BootstrapRelease,signal?:AbortSignal) {
  const states=new Map<string,string>(),pending=treePaths(release);let next=0;
  await Promise.all(Array.from({length:8},async()=>{
    while(next<pending.length){signal?.throwIfAborted();const path=pending[next++]!;
      states.set(path,(await pathState(join(release.root,path))).state);}
  }));
  return stateDigest(release,states);
}
/** No ancestor can provide a checkout, package fallback, or ambient NODE_PATH dependency. */
async function refuseAmbientDependencies(root:string) {
  assert.equal(await realpath(root),root);
  for(let parent=root;;parent=dirname(parent)) {
    for(const name of [".git","node_modules"]){
      try{await lstat(join(parent,name));throw new Error("ambient_installed_dependency_or_checkout_refused");}
      catch(error){if(!(error instanceof Error && "code" in error && error.code==="ENOENT"))throw error;}
    }
    if(dirname(parent)===parent)break;
  }
}
/** Returns the state of every path, each read before that path's contents. */
async function verifyInstalledArtifacts(release:FullRelease|Web2BootstrapRelease,signal?:AbortSignal) {
  const started=performance.now(),fileCount=Object.keys(release.files).length;
  let filesVerified=0,completed=false;
  const facts={event:"installed-artifact-verification",sourceHead:release.sourceHead,artifactDigest:release.artifactDigest,fileCount};
  console.error(JSON.stringify({...facts,phase:"start",at:Date.now()}));
  try{
  assert((release.schema==="pirate.complete-linux-release/1" || release.schema==="pirate.complete-linux-web2-release/1" ||
    release.schema==="pirate.linux-web2-bootstrap-release/1") &&
    /^[a-f0-9]{40}$/.test(release.sourceHead) && /^[a-f0-9]{40}$/.test(release.sourceTree));
  installedExecutionPaths(release);
  // The signed record is external to this immutable tree.
  await refuseAmbientDependencies(release.root);
  const states=new Map<string,string>();
  const expected=Object.keys(release.files).sort(),found:string[]=[];
  async function walk(path:string,prefix:string) {
    const {s:directory,state}=await pathState(path);assert(directory.isDirectory() && !(directory.mode&0o222n),"immutable_installed_directory_required");
    states.set(prefix.slice(0,-1),state);
    for(const row of await readdir(path,{withFileTypes:true})){
      assert(!row.isSymbolicLink());const rel=prefix+row.name;
      if(row.isDirectory())await walk(join(path,row.name),rel+"/");else{assert(row.isFile());found.push(rel);}
    }
  }
  await walk(release.root,"");assert.deepEqual(found.sort(),expected,"complete_release_pathset_changed");
  // The immutable inventory can contain tens of thousands of small dependency
  // files. Bound concurrent reads instead of serializing every filesystem
  // round-trip; check every original byte/path/mode and settle all reads before
  // returning or refusing. There is no cached or skipped verification.
  const entries=Object.entries(release.files);let next=0;
  const verified=await Promise.allSettled(Array.from({length:Math.min(8,entries.length)},async()=>{
   const buffer=Buffer.allocUnsafeSlow(64*1024); // one per worker, reused for every file it reads
   for(;;){signal?.throwIfAborted();const index=next++;if(index>=entries.length)return;const [path,sha]=entries[index]!;
    assert(!path.startsWith("/") && path.split("/").every(x=>x && x!=="." && x!==".."));
    const file=join(release.root,path),{s,state}=await pathState(file);assert(s.isFile() && !s.isSymbolicLink());
    assert.equal(await realpath(file),file,"installed_symlink_ancestor_refused");
    assert(!(s.mode&0o222n),"immutable_installed_file_required");
    assert.equal(await digestFile(file,buffer,signal),sha,"complete_release_bytes_changed");
    states.set(path,state);filesVerified++;
   }
  }));
  const failures=verified.filter((result):result is PromiseRejectedResult=>result.status==="rejected");
  if(failures.length)throw failures[0]!.reason;
  for(const [path,sha] of Object.entries(release.sourceHashes)) {
    assert(!path.startsWith("/") && path.split("/").every(x=>x && x!=="." && x!==".."));
    assert.equal(release.files["source/"+path],sha,"installed_authored_source_missing");
  }
  for(const [path,sha] of Object.entries(release.files))if(path.startsWith("source/") && !path.split("/").includes("node_modules"))
    assert.equal(release.sourceHashes[path.slice(7)],sha,"authored_installed_source_digest_missing");
  const tsx=JSON.parse(await readFile(join(release.root,"toolchain/node_modules/tsx/package.json"),"utf8"));
  assert(tsx.name==="tsx" && tsx.version===release.execution.tsxVersion,"installed_loader_version_changed");
  const sourcePackage=JSON.parse(await readFile(join(release.sourceRoot,"package.json"),"utf8"));
  assert(sourcePackage.type==="module","installed_source_esm_required");
  assert(/^sha256:[a-f0-9]{64}$/.test(release.imageId),"actual_post_build_image_identity_required");
  for(const file of ["application.mjs","queue.mjs","maintenance.mjs","database.worker.js","bucket.worker.js",
    "object-entry.worker.js","shared.worker.js","zod.worker.js","assets.worker.mjs","asset-index.json","egress-policy.worker.mjs","deny.worker.mjs",
    "full-gateway.worker.mjs","full-startup.worker.mjs","selected-handler-observer.worker.mjs","maintenance.bootstrap.mjs","cold-reconcile.worker.mjs",
    "workerd","workerd.capnp","full-launch.mjs","migration-plan.json"])
    assert(Object.hasOwn(release.files,file),"complete_native_module_missing");
  assert(Object.hasOwn(release.sourceHashes,"services/community-application.ts") &&
    Object.hasOwn(release.sourceHashes,"services/linux-community.ts"),"actual_owning_application_source_required");
  assert.equal(release.sourceDigest,"0x"+canonicalDigest(release.sourceHashes));
  assert.equal(release.artifactDigest,"0x"+canonicalDigest(release.files));
  completed=true;
  return stateDigest(release,states);
  }finally{
   console.error(JSON.stringify({...facts,phase:"end",at:Date.now(),elapsedMs:performance.now()-started,
     filesVerified,outcome:completed?"verified":"refused"}));
  }
}
declare const installedArtifactVerificationScopeBrand:unique symbol;
export interface InstalledArtifactVerificationScope {
  readonly [installedArtifactVerificationScopeBrand]:true;
}
/** Per release identity, the tree state that was checked. `handed` came from the
 * process that started this one, and counts only after its state is read again. */
const verifiedArtifactScopes=new WeakMap<InstalledArtifactVerificationScope,{verified:Map<string,string>;handed:Map<string,string>}>();
const scopeOf=(scope:InstalledArtifactVerificationScope)=>{
  const found=verifiedArtifactScopes.get(scope);
  assert(found,"invalid_installed_artifact_verification_scope");
  return found;
};
/** Create an unforgeable verification scope bounded to one operation. Never share across operations or restarts.
 * The one exception is the service start's own scope. Requests of that same process may use it to read an
 * upgrade's records, because a site that was never upgraded reads no release file for them either. */
export function createInstalledArtifactVerificationScope():InstalledArtifactVerificationScope {
  const scope=Object.freeze({}) as InstalledArtifactVerificationScope;
  verifiedArtifactScopes.set(scope,{verified:new Map(),handed:new Map()});
  return scope;
}
/** For the process that this one starts next, inside the same start, and for
 * later reads of this one that only observe. The receiver compares every path. */
export const handOverVerifiedArtifacts=(scope:InstalledArtifactVerificationScope)=>JSON.stringify([...scopeOf(scope).verified]);
export function acceptVerifiedArtifacts(scope:InstalledArtifactVerificationScope,text:string) {
  const rows:unknown=JSON.parse(text);
  assert(Array.isArray(rows) && rows.length<=16 && rows.every(row=>Array.isArray(row) && row.length===2 &&
    row.every(x=>typeof x==="string" && /^[a-f0-9]{64}$/.test(x))),"invalid_installed_artifact_handover");
  for(const [identity,state] of rows as Array<[string,string]>)scopeOf(scope).handed.set(identity,state);
}
/** Whether nothing in the tree moved since the other process read all of it. */
async function handedTreeUnchanged(release:FullRelease|Web2BootstrapRelease,handed:string,signal?:AbortSignal) {
  const started=performance.now();
  await refuseAmbientDependencies(release.root);
  // A path that is gone is for the whole check to refuse.
  const unchanged=await readTreeState(release,signal).then(state=>state===handed,()=>false);
  signal?.throwIfAborted();
  console.error(JSON.stringify({event:"installed-artifact-recheck",sourceHead:release.sourceHead,artifactDigest:release.artifactDigest,
    at:Date.now(),elapsedMs:performance.now()-started,outcome:unchanged?"unchanged":"changed"}));
  return unchanged;
}
const artifactIdentity=(release:FullRelease|Web2BootstrapRelease,trust:TrustAnchor)=>canonicalDigest({
  web2:release.schema!=="pirate.complete-linux-release/1",
  trustKeyId:trust.keyId,
  trustPublicKey:canonicalPublicKeyIdentity(trust),
  root:release.root,
  sourceRoot:release.sourceRoot,
  sourceHead:release.sourceHead,
  sourceTree:release.sourceTree,
  execution:release.execution,
  files:release.files,
  sourceHashes:release.sourceHashes,
  artifactDigest:release.artifactDigest,
  sourceDigest:release.sourceDigest,
  imageId:release.imageId,
});
async function verifyInstalledArtifactsInScope(release:FullRelease|Web2BootstrapRelease,trust:TrustAnchor,scope?:InstalledArtifactVerificationScope,signal?:AbortSignal) {
  if(scope===undefined){await verifyInstalledArtifacts(release,signal);return;}
  const {verified,handed}=scopeOf(scope);
  installedExecutionPaths(release);
  const identity=artifactIdentity(release,trust);
  if(verified.has(identity))return;
  const before=handed.get(identity);
  // Any difference means reading every byte again, which decides as always.
  verified.set(identity,before!==undefined && await handedTreeUnchanged(release,before,signal)
    ?before:await verifyInstalledArtifacts(release,signal));
}
export async function verifyWeb2BootstrapRelease(record:SignedRecord<Web2BootstrapRelease>,trust:TrustAnchor,scope?:InstalledArtifactVerificationScope,signal?:AbortSignal) {
  const release=verifyRecord(record,trust);
  assert(release.schema==="pirate.linux-web2-bootstrap-release/1","explicit_web2_bootstrap_required");
  assert.deepEqual(Object.keys(release).sort(),["artifactDigest","execution","files","imageId","root","schema",
    "sourceDigest","sourceHashes","sourceHead","sourceRoot","sourceTree"].sort(),"bootstrap_must_not_prebind_community");
  await verifyInstalledArtifactsInScope(release,trust,scope,signal);return release;
}
export async function verifyInstalledRelease(record:SignedRecord<FullRelease>,trust:TrustAnchor,scope?:InstalledArtifactVerificationScope) {
  const release=verifyRecord(record,trust);
  assert(release.schema==="pirate.complete-linux-release/1" || release.schema==="pirate.complete-linux-web2-release/1");
  await verifyInstalledArtifactsInScope(release,trust,scope);
  assert.deepEqual(release.graph.requiredRoles,release.requiredRoles);
  const hasCommunitySpeech=release.graph.applicationBindings.some(b=>b.name==="COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON") ||
    (typeof release.graph.stateRoots.telegram==="string" && release.graph.stateRoots.telegram.length>0 && !release.graph.secretBindings.some(b=>b.name==="ALIGNMENT_ELEVENLABS_API_KEY"));
  const hasCommunityTelegram=release.graph.applicationBindings.some(b=>b.name==="TELEGRAM_WIZARD_MANAGED" && b.text==="1");
  const hasCommunityDanceRenderer=release.graph.actors.some(a=>a.bindings.some(b=>b.service==="community-dance-renderer"));
  renderFullNativeConfig(release.graph,"serve","1".repeat(64),undefined,release.graph.socket,release.schema==="pirate.complete-linux-web2-release/1",hasCommunitySpeech,hasCommunityTelegram,hasCommunityDanceRenderer); // structure only; launcher supplies fresh actual boot ID
  assert.equal(release.graph.releaseRoot,release.root);
  assert.equal(release.graph.migrationPlanFile,join(release.root,"migration-plan.json"),"exact_installed_migration_plan_required");
  return release;
}
/** Real producer over already-built owning artifacts. It does not compile or
 * replace any handler. Signature requires the actual installed issuer. */
export async function produceInstalledRelease(input:{
  record:SignedRecord<FullRelease>;trust:TrustAnchor;directory:string;lease:OperationLease;
}) {
  const release=await verifyInstalledRelease(input.record,input.trust);
  const evidence=await immutableRecord(input.directory,"complete-release-"+release.artifactDigest.slice(2),input.record,input.lease);
  return {release,evidence};
}

