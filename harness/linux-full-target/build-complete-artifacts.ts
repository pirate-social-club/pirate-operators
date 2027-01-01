import assert from "node:assert/strict";
import {mkdir,writeFile,readFile,realpath,chmod,lstat} from "node:fs/promises";
import {join,dirname,extname,resolve} from "node:path";
import {createHash,X509Certificate} from "node:crypto";
import {assertVpsInput,checkApplication,checkBundle} from "./vps-inputs.ts";
import {serviceInterfaceBytes,serviceInterfaceFile} from "../../deploy/linux/web2-service-interface.ts";
import {buildCommunityArtifacts} from "../community-artifacts.ts";
import {communityMigrations} from "../package-migrations.ts";
import {runOwnedCommand} from "../../deploy/linux/backend-command.ts";
import type {OperationLease} from "../../deploy/linux/backend-state.ts";
import {SONG_ENGAGEMENT_MIGRATION} from "../../deploy/linux/web2-append-only-migrations.ts";
import type {Web2SchemaPlan} from "../../deploy/linux/web2-initialization.ts";
import {web2PrivatePracticeActorModules,type Web2PrivatePracticeActivityFlags} from "../../deploy/linux/web2-private-practice-release.ts";
import {sealReleaseTree} from "./release-tree-modes.ts";
import {AUTHOR_SOURCE,authorFiles,authorGraph} from "./private-live-author-files.ts";
import {authorFileList} from "../../deploy/linux/private-live-service.ts";
/** Build real owning bytes; no Docker/provider execution or simulated consumer.
 * Root materializes the exact accepted source/prerequisites before this gate. */
export async function buildCompleteLinuxArtifacts(input:{
 profile?:"web2-first-song/1";
 privatePractice?:Web2PrivatePracticeActivityFlags;
 telegram?:boolean;
 live?:boolean;
 pirateNames?:boolean;
 sourceRoot:string;assetDirectory:string;output:string;rawOutputDirectory:string;lease:OperationLease;
 migrations:Parameters<typeof buildCommunityArtifacts>[0]["migrations"];
 node:string;nodeSha256:string;esbuildCLI:string;esbuildCLISha256:string;esbuildNative:string;esbuildNativeSha256:string;
 signal:AbortSignal;environment:NodeJS.ProcessEnv;
 backendModules:Array<{source:string;output:string;sha256:string}>;
 // Complete selected dependency/tsx closure: every file is explicitly pinned,
 // copied as bytes (never checkout symlinks), and covered by release.files.
 toolchainModules:Array<{source:string;output:string;sha256:string;executable?:boolean}>;
 wizardFiles:Array<{source:string;path:string;sha256:string}>;
 memberFiles?:Array<{source:string;path:string;sha256:string}>;
 listenerFiles?:Array<{source:string;path:string;sha256:string}>;
 actorModules:Array<{source:string;output:string}>;
 migrationPlan:Array<{name:string;sha256:string;sql:string;statements:string[]}>;
 web2Schema?:Web2SchemaPlan;
 native:{path:string;sha256:string};schema:{path:string;sha256:string};licenses:Array<{path:string;output:string;sha256:string}>;
 nativeModules:Array<{path:string;output:string;sha256:string}>;
}) {
 assert(input.profile===undefined || input.profile==="web2-first-song/1","explicit_linux_build_profile_required");
 const web2=input.profile==="web2-first-song/1";
 assert(web2===Boolean(input.web2Schema),"explicit_web2_schema_selection_required");
 if(input.privatePractice){
  assert(web2,"web2_private_practice_requires_web2_profile");
  assert(!input.privatePractice.dance || input.migrations.privateDance===true,"web2_private_dance_migrations_required");
 }
 if(input.telegram){
  assert(web2,"web2_telegram_requires_web2_profile");
 }
 if(input.live){
  assert(web2,"web2_live_requires_web2_profile");
  assert(input.migrations.liveSwarm===true,"web2_live_migrations_required");
 }
 if(input.pirateNames){
  assert(web2,"web2_pirate_names_requires_web2_profile");
 }
 if(input.migrations.livePaid===true){
  assert(web2 && input.live===true && input.migrations.liveSwarm===true &&
   input.migrations.studyGraderV5===true,"web2_live_paid_schema_required");
  const names=input.migrationPlan.map(row=>row.name);
  assert.deepEqual(names,communityMigrations(names,input.migrations),"web2_live_paid_migration_plan_required");
 }
 if(input.migrations.drawingSender===true){
  assert(web2 && input.migrations.quicknet===true && input.migrations.studyGraderV5===true,"web2_drawing_sender_schema_required");
  const names=input.migrationPlan.map(row=>row.name);
  assert.deepEqual(names,communityMigrations(names,input.migrations),"web2_drawing_sender_migration_plan_required");
 }
 // A private-practice lesson starts under grader v5, which the base CHECK refuses.
 if(input.privatePractice)assert(input.migrations.studyGraderV5===true,"web2_study_grader_migration_required");
 const mergedActors=[...input.actorModules];
 if(input.privatePractice){
  const seen=new Set(mergedActors.map(x=>x.output));
  for(const mod of web2PrivatePracticeActorModules(input.privatePractice)){
   if(!seen.has(mod.output)){mergedActors.push(mod);seen.add(mod.output);}
  }
 }
 assert(await realpath(input.sourceRoot)===input.sourceRoot && !input.output.startsWith(input.sourceRoot+"/"));
 const sha=(b:Uint8Array|string)=>createHash("sha256").update(b).digest("hex");
 const songRequired="web2_song_engagement_migration_required";
 const required=web2?input.migrationPlan.filter(row=>/^(0002|0033)_/.test(row.name)):[];
 if(web2){
  // Both lists come from the same directory. Agreement alone cannot detect a missing or replaced file.
  const {name,sha256,statements,needs:[first]}=SONG_ENGAGEMENT_MIGRATION;
  assert.deepEqual(required.map(row=>row.name),[first,name],songRequired);
  for(const row of required){
   const pin=row.name===name?sha256:"d88276395d3bf52dfbaaa3eee87c5c37b189f71b1cc111ab8de7558fb3ee30f4";
   assert(row.sha256===pin && typeof row.sql==="string" && sha(row.sql)===pin,songRequired);
   // These two pinned files use semicolons only at statement boundaries.
   assert.deepEqual(row.statements,row.sql.split(/(?<=;)(?=\s*\S)/),songRequired);
  }
  assert(required[1]!.statements.length===statements,songRequired);
 }
 assert(sha(await readFile(input.esbuildCLI))===input.esbuildCLISha256 && sha(await readFile(input.esbuildNative))===input.esbuildNativeSha256);
 // The existing producer keeps actual selected migrations/assets/source hashes.
 const owning=await buildCommunityArtifacts({sourceRoot:input.sourceRoot,assetDirectory:input.assetDirectory,target:"linux",migrations:input.migrations});
 assert(owning.entrypoint==="services/linux-community.ts");
 assert.deepEqual(input.migrationPlan.map(x=>x.name),owning.migrations);
 for(const row of required){
  assert(owning.sourceHashes["apps/community-wizard/infra/migrations/"+row.name]==="0x"+row.sha256,songRequired);
 }
 assert(!input.rawOutputDirectory.startsWith(input.output+"/") && input.rawOutputDirectory!==input.output);
 await mkdir(input.output,{mode:0o700});
 // The installed verifier requires package.json and the two application sources.
 // Build-only inputs, including the whole client tree, stay in the producer's inventory.
 if(web2)await checkApplication(input.sourceRoot,owning.bytes);
 const sources=web2?["package.json","services/linux-community.ts","services/community-application.ts"].map(
  name=>[name,owning.sourceHashes[name]] as const):Object.entries(owning.sourceHashes);
 const files:Record<string,string>={},sourceHashes=Object.fromEntries(sources.map(([k,v])=>{assert(typeof v==="string","owning_source_hash_type_required");return [k,v.replace(/^0x/,"")];})),write=async(name:string,bytes:Uint8Array)=>{
   assert(!name.startsWith("/") && name.split("/").every(x=>x && x!=="." && x!==".."));
   assert(!Object.hasOwn(files,name),"duplicate_installed_output");
   await mkdir(dirname(join(input.output,name)),{recursive:true,mode:0o700});
   await writeFile(join(input.output,name),bytes,{flag:"wx",mode:0o444});files[name]=sha(bytes);
 };
 await write("application.mjs",owning.bytes);
 if(web2)await write(serviceInterfaceFile,Buffer.from(serviceInterfaceBytes));
 const modules=[
  ["queue.mjs","deploy/linux/durable-queue-worker.ts"],["maintenance.mjs","deploy/linux/durable-maintenance-worker.ts"],
  ["cold-reconcile.worker.mjs","deploy/linux/cold-reconcile.worker.ts"],
  ["full-startup.worker.mjs","deploy/linux/full-startup.worker.ts"],
  ["selected-handler-observer.worker.mjs","deploy/linux/selected-handler-observer.worker.ts"],
  ["maintenance.bootstrap.mjs","deploy/linux/maintenance.bootstrap.mjs"],
  ["full-launch.mjs",web2?"deploy/linux/web2-launch.ts":"deploy/linux/full-launch.ts"],
  ...(web2?[["web2-fixture-egress.worker.mjs","deploy/linux/web2-fixture-egress.worker.ts"]]:[]),
  ...mergedActors.map(x=>[x.output,x.source])
 ];
 for(const [output,source] of modules){
  assert(source && output);
  if(web2)assertVpsInput(source);
  const graph=join(input.rawOutputDirectory,output+".inputs.json");
  sourceHashes[source]=sha(await readFile(join(input.sourceRoot,source)));
  await runOwnedCommand({lease:input.lease,executable:input.esbuildNative,executableSha256:input.esbuildNativeSha256,
   argv:[join(input.sourceRoot,source!),"--bundle",output==="full-launch.mjs"?"--platform=node":web2?"--platform=browser":"--platform=neutral","--format=esm","--target=es2024","--external:cloudflare:workers","--external:node:*",
    ...(web2?["--metafile="+graph]:[]),"--outfile="+join(input.output,output!)],
   environment:input.environment,cwd:input.sourceRoot,outputDirectory:input.rawOutputDirectory,
   name:"bundle-"+output!.replace(/[^A-Za-z0-9_-]/g,"-"),seconds:90,signal:input.signal,completedArtifactChild:true});
  if(web2)checkBundle(JSON.parse(await readFile(graph,"utf8")));
  files[output!]=sha(await readFile(join(input.output,output!)));
  await chmod(join(input.output,output!),0o444);
 }
 for(const name of ["full-gateway.worker.mjs","egress-policy.worker.mjs","deny.worker.mjs","assets.worker.mjs"]){
  const body=await readFile(join(input.sourceRoot,"deploy/linux",name));await write(name,body);sourceHashes["deploy/linux/"+name]=sha(body);
 }
 const sourceInputs=new Map<string,string>();
 for(const row of input.backendModules){
  assert(row.output.startsWith("source/"),"backend_must_retain_installed_relative_source_layout");
  const body=await readFile(row.source);assert.equal(sha(body),row.sha256);await write(row.output,body);
  if(row.output==="source/backend.ts")await chmod(join(input.output,row.output),0o400);
  const relative=row.output.slice(7);
  if(!relative.split("/").includes("node_modules")){
   if(Object.hasOwn(sourceHashes,relative))assert.equal(sourceHashes[relative],row.sha256,"selected_source_collision");
   sourceHashes[relative]=row.sha256;sourceInputs.set(relative,row.source);
  }
 }
 for(const row of [...input.nativeModules,...input.licenses]){const body=await readFile(row.path);assert.equal(sha(body),row.sha256);await write(row.output,body);}
 const node=await readFile(input.node);assert.equal(sha(node),input.nodeSha256);
 await write("toolchain/node",node);await chmod(join(input.output,"toolchain/node"),0o555);
 // The slim image has no OS trust store. Use only the bundled Mozilla roots
 // from the verified Node executable, never ambient host or extra CA files.
 const rootsOutput=await runOwnedCommand({lease:input.lease,executable:join(input.output,"toolchain/node"),executableSha256:input.nodeSha256,
  argv:["--input-type=commonjs","-e","process.stdout.write(JSON.stringify(require('node:tls').rootCertificates))"],
  environment:{HOME:process.env.HOME,PATH:"/usr/bin:/bin",TZ:"UTC"},cwd:input.sourceRoot,
  outputDirectory:input.rawOutputDirectory,name:"node-bundled-root-certificates",seconds:30,signal:input.signal,completedMetadataChild:true});
 assert((await lstat(rootsOutput.stdoutPath)).size<=1024*1024,"bundled_ca_output_too_large");
 const roots:unknown=JSON.parse(await readFile(rootsOutput.stdoutPath,"utf8"));
 assert(Array.isArray(roots) && roots.length>0 && roots.length<=1024,"bundled_ca_store_required");
 for(const pem of roots){assert(typeof pem==="string" && pem.startsWith("-----BEGIN CERTIFICATE-----") && pem.trimEnd().endsWith("-----END CERTIFICATE-----"),"bundled_ca_pem_invalid");new X509Certificate(pem);}
 await write("toolchain/ca-certificates.crt",Buffer.from(roots.join("\n")+"\n"));
 for(const row of input.toolchainModules){
  assert(row.output.startsWith("toolchain/node_modules/"),"pinned_loader_closure_layout_required");
  const body=await readFile(row.source);assert.equal(sha(body),row.sha256);await write(row.output,body);
  if(row.executable)await chmod(join(input.output,row.output),0o555);
 }
 for(const row of input.wizardFiles){
  const body=await readFile(row.source);assert.equal(sha(body),row.sha256);await write("wizard/"+row.path,body);
 }
 for(const row of input.memberFiles??[]){
  const body=await readFile(row.source);assert.equal(sha(body),row.sha256);await write("member/"+row.path,body);
 }
 for(const row of input.listenerFiles??[]){
  const body=await readFile(row.source);assert.equal(sha(body),row.sha256);await write("listener/"+row.path,body);
 }
 const assets:Record<string,unknown>={},mime:Record<string,string>={".html":"text/html; charset=utf-8",".css":"text/css; charset=utf-8",".js":"text/javascript; charset=utf-8",".json":"application/json",".svg":"image/svg+xml",".mp3":"audio/mpeg",".png":"image/png",".webp":"image/webp",".woff2":"font/woff2"};
 for(const [name,expected] of Object.entries(owning.assets)){
  const body=await readFile(join(resolve(input.sourceRoot,input.assetDirectory),name));assert.equal("0x"+sha(body),expected);
  await write("assets/"+name,body);assets[name]={sha256:sha(body),contentType:mime[extname(name)]??"application/octet-stream"};
 }
 await write("asset-index.json",Buffer.from(JSON.stringify(assets)));
 for(const row of input.migrationPlan){const source=await readFile(join(input.sourceRoot,"apps/community-wizard/infra/migrations",row.name));
  assert(sha(source)===row.sha256 && source.toString("utf8")===row.sql && row.statements.join("")===row.sql);await write("sql/"+row.name,source);}
 if(input.web2Schema)for(const row of input.web2Schema.overlays){
  const source=await readFile(join(input.sourceRoot,row.name));
  assert(sha(source)===row.sha256 && source.toString("utf8")===row.sql && row.statements.join("")===row.sql,"web2_schema_source_changed");
  await write("sql/"+row.name.split("/").at(-1),source);
 }
 if(web2)assert.deepEqual(Object.keys(files).filter(path=>/^sql\/(0002|0033)_/.test(path)).sort(),
  ["sql/"+SONG_ENGAGEMENT_MIGRATION.needs[0],"sql/"+SONG_ENGAGEMENT_MIGRATION.name],songRequired);
 const nativeIdentity=sha(Buffer.from(JSON.stringify({sourceHashes,files,migrations:input.migrationPlan.map(({name,sha256})=>({name,sha256}))})));
 // The unchanged component bootstrap's qualification flag stays component-only;
 // no full-profile readiness is inferred from migration/object initialization.
 await write("migration-plan.json",Buffer.from(JSON.stringify({schema:"pirate.linux-migration-plan/1",qualificationOnly:true,releaseSha256:nativeIdentity,migrations:input.migrationPlan,
  ...(input.web2Schema?{web2Schema:input.web2Schema}:{})})));
 const native=await readFile(input.native.path),schema=await readFile(input.schema.path);
 assert(sha(native)===input.native.sha256 && sha(schema)===input.schema.sha256);
 await write("workerd",native);await chmod(join(input.output,"workerd"),0o555);await write("workerd.capnp",schema);
 for(const [relative,digest] of Object.entries(sourceHashes)){
  if(web2)assertVpsInput(relative);
  const body=await readFile(sourceInputs.get(relative)??join(input.sourceRoot,relative));
  assert.equal(sha(body),digest.replace(/^0x/,""));
  const output="source/"+relative;
  if(Object.hasOwn(files,output))assert.equal(files[output],sha(body));else await write(output,body);
 }
 if(web2 && Object.hasOwn(files,AUTHOR_SOURCE)){
  const graph=join(input.rawOutputDirectory,"private-live-author.json");
  await runOwnedCommand({lease:input.lease,executable:input.esbuildNative,executableSha256:input.esbuildNativeSha256,
   argv:authorGraph(graph,join(input.rawOutputDirectory,"private-live-author.mjs")),
   environment:input.environment,cwd:input.output,outputDirectory:input.rawOutputDirectory,
   name:"private-live-author-files",seconds:90,signal:input.signal,completedArtifactChild:true});
  const list=await authorFiles(input.output,JSON.parse(await readFile(graph,"utf8")),path=>Object.hasOwn(files,path));
  await write(authorFileList,Buffer.from(JSON.stringify(list)));
 }
 for(const name of ["source/backend.ts","source/package.json","source/deploy/linux/local-install-main.ts",
  ...(web2?["source/deploy/linux/web2-local-installation.ts","source/deploy/linux/web2-launch.ts",
    "source/deploy/linux/web2-service.ts",
    "source/deploy/linux/web2-runtime-binding.ts",
    ...(input.telegram?["source/deploy/linux/web2-telegram-release.ts"]:[]),
    ...(input.live?["source/deploy/linux/web2-live-release.ts"]:[]),
    ...(input.pirateNames?["source/deploy/linux/web2-pirate-names-release.ts"]:[]),
    "source/packages/community/web2-native-business-binding.ts"]:
    ["source/deploy/linux/local-target-services.ts","source/deploy/linux/shared-v2-result-producer.ts"]),
  "toolchain/node_modules/tsx/dist/loader.mjs","toolchain/node_modules/tsx/package.json","wizard/index.html"])
  assert(Object.hasOwn(files,name),"installed_backend_loader_or_asset_closure_missing: "+name);
 await sealReleaseTree(input.output);
 return {owning,files,sourceHashes,nativeIdentity,output:input.output,dockerExecuted:false,
  releaseSchema:web2?"pirate.complete-linux-web2-release/1" as const:"pirate.complete-linux-release/1" as const,
  execution:{node:"toolchain/node" as const,nodeSha256:input.nodeSha256,nodeVersion:"v24.18.1" as const,
   loader:"toolchain/node_modules/tsx/dist/loader.mjs" as const,tsxVersion:"4.20.6" as const,backend:"source/backend.ts" as const},
  remainingExecutionInputs:["actual post-build signed release/image identity and exact installed path/resource mapping","genuine current signed create template/profile and managed key channels","actual one-host create/publication/restart qualification"]};
}

